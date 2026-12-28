/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for applyBundle (consumer-side).
 *
 * Round-trips a real bundle (CA + node cert via openssl, real GCM
 * encryption) through applyBundle and asserts the on-disk artefacts:
 * TLS files at the expected paths/modes, bootstrap-config.yml carries the
 * cluster wiring with the correct mTLS pointers.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const yaml = require('js-yaml');

const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const Bundle = require('../../src/bootstrap/Bundle.ts');
const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
const applyBundleMod = require('../../src/bootstrap/applyBundle.ts');

const PASSPHRASE = 'test-pass-1234';

/** Build a real, signed bundle in `caDir` so the test exercises the genuine
 *  encryption + validation path. */
function makeArmoredBundle (caDir, overrides = {}) {
  const ca = new ClusterCA({ dir: caDir });
  ca.ensure();
  const { certPem, keyPem } = ca.issueNodeCert({
    coreId: 'core-b', ip: '203.0.113.7', hostname: 'core-b.mc.example.com'
  });
  const bundle = Bundle.assemble(Object.assign({
    cluster: {
      domain: 'mc.example.com',
      ackUrl: 'https://core-a.mc.example.com/system/admin/cores/ack',
      joinToken: '0123456789abcdef0123456789abcdef',
      caCertPem: ca.getCACertPem()
    },
    node: {
      id: 'core-b',
      ip: '203.0.113.7',
      hosting: 'us-east-1',
      url: 'https://core-b.mc.example.com',
      certPem,
      keyPem
    },
    platformSecrets: {
      auth: {
        adminAccessKey: 'admin-key-0123456789abcdef0123',
        filesReadTokenSecret: 'files-secret-0123456789abcdef0'
      }
    },
    rqlite: { raftPort: 4002, httpPort: 4001 }
  }, overrides));
  return BundleEncryption.encrypt(bundle, PASSPHRASE);
}

describe('[APPLYBUNDLE] applyBundle', function () {
  this.timeout(20_000);

  let tmp;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-apply-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('decrypts, validates, writes TLS files and bootstrap-config.yml', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca'));
    const configDir = path.join(tmp, 'config');
    const tlsDir = path.join(tmp, 'tls');

    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir
    });

    assert.equal(result.coreId, 'core-b');
    assert.equal(result.ackUrl, 'https://core-a.mc.example.com/system/admin/cores/ack');
    assert.equal(result.joinToken, '0123456789abcdef0123456789abcdef');
    assert.match(result.tlsFingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    // TLS files written, modes correct
    assert.equal(result.tlsPaths.caFile, path.join(tlsDir, 'ca.crt'));
    assert.equal(result.tlsPaths.certFile, path.join(tlsDir, 'node.crt'));
    assert.equal(result.tlsPaths.keyFile, path.join(tlsDir, 'node.key'));
    assert.ok(fs.readFileSync(result.tlsPaths.caFile, 'utf8').includes('BEGIN CERTIFICATE'));
    assert.ok(fs.readFileSync(result.tlsPaths.certFile, 'utf8').includes('BEGIN CERTIFICATE'));
    assert.ok(fs.readFileSync(result.tlsPaths.keyFile, 'utf8').includes('PRIVATE KEY'));
    assert.equal(fs.statSync(result.tlsPaths.keyFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(result.tlsPaths.caFile).mode & 0o777, 0o644);

    // bootstrap-config.yml written and parses to expected shape
    assert.equal(result.configPath, path.join(configDir, 'bootstrap-config.yml'));
    const yamlSrc = fs.readFileSync(result.configPath, 'utf8');
    assert.match(yamlSrc, /^# Written by `bin\/master\.js --bootstrap`/);
    const parsed = yaml.load(yamlSrc);
    assert.equal(parsed.core.id, 'core-b');
    assert.equal(parsed.core.url, 'https://core-b.mc.example.com');
    assert.equal(parsed.core.ip, '203.0.113.7');
    assert.equal(parsed.core.hosting, 'us-east-1');
    assert.equal(parsed.dns.domain, 'mc.example.com');
    assert.equal(parsed.dnsLess.isActive, false);
    assert.equal(parsed.cluster.discoveryEnabled, true);
    assert.equal(parsed.auth.adminAccessKey, 'admin-key-0123456789abcdef0123');
    assert.equal(parsed.auth.filesReadTokenSecret, 'files-secret-0123456789abcdef0');
    assert.equal(parsed.storages.engines.rqlite.raftPort, 4002);
    assert.equal(parsed.storages.engines.rqlite.url, 'http://localhost:4001');
    assert.deepEqual(parsed.storages.engines.rqlite.tls, {
      caFile: result.tlsPaths.caFile,
      certFile: result.tlsPaths.certFile,
      keyFile: result.tlsPaths.keyFile,
      verifyClient: true
    });
    // override file is 0600 (carries adminAccessKey)
    assert.equal(fs.statSync(result.configPath).mode & 0o777, 0o600);
    // v1-shaped bundle (no platformSecrets.letsEncrypt) ⇒ no override.letsEncrypt
    assert.equal(parsed.letsEncrypt, undefined);
    // joining cores default to non-voter (safe by default)
    assert.equal(parsed.core.nonVoter, true);
  });

  it('[APBX1] across filesystems, the private key is created 0600 in the target directory', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-xdev'));
    const tlsDir = path.join(tmp, 'tls-xdev');
    const keyFile = path.join(tlsDir, 'node.key');
    const { renameSync, openSync } = fs;
    const keyTmpOpens = [];
    let keyTmpModeAtRename = null;
    fs.renameSync = function (from, to) {
      if (from.includes(applyBundleMod.STAGING_PREFIX)) {
        const err = new Error('cross-device link not permitted');
        err.code = 'EXDEV';
        throw err;
      }
      if (to === keyFile) keyTmpModeAtRename = fs.statSync(from).mode & 0o777;
      return renameSync.apply(this, arguments);
    };
    fs.openSync = function (p, flags, mode) {
      if (typeof p === 'string' && p.startsWith(keyFile + '.tmp-')) keyTmpOpens.push({ flags, mode });
      return openSync.apply(this, arguments);
    };
    let result;
    try {
      result = await applyBundleMod.applyBundle({
        armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-xdev'), tlsDir
      });
    } finally {
      fs.renameSync = renameSync;
      fs.openSync = openSync;
    }
    assert.deepEqual(keyTmpOpens, [{ flags: 'wx', mode: 0o600 }]);
    assert.equal(keyTmpModeAtRename, 0o600);
    assert.equal(fs.statSync(result.tlsPaths.keyFile).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(result.tlsPaths.keyFile, 'utf8').includes('PRIVATE KEY'));
    assert.deepEqual(fs.readdirSync(tlsDir).sort(), ['ca.crt', 'node.crt', 'node.key']);
  });

  // The Docker image: the configuration directory stays root-owned, the
  // server runs as `node`, the entrypoint prepares bootstrap-config.yml.
  it('[APBF1] a config directory this user cannot write: staged elsewhere (0700), the prepared file written in place', async function () {
    if (typeof process.getuid === 'function' && process.getuid() === 0) this.skip(); // root writes anywhere
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-ro'));
    const configDir = path.join(tmp, 'config-ro');
    const tlsDir = path.join(tmp, 'tls-ro');
    const configPath = path.join(configDir, 'bootstrap-config.yml');
    fs.mkdirSync(configDir);
    fs.writeFileSync(configPath, 'former: content\n'.repeat(200), { mode: 0o644 });
    const inode = fs.statSync(configPath).ino;
    fs.chmodSync(configDir, 0o555);
    try {
      const staged = await applyBundleMod.stageBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir });
      assert.ok(!staged.stagingDir.startsWith(configDir + path.sep), staged.stagingDir);
      assert.equal(fs.statSync(staged.stagingDir).mode & 0o777, 0o700);
      staged.commit();
      assert.equal(fs.existsSync(staged.stagingDir), false);
      assert.equal(fs.statSync(configPath).ino, inode, 'written in place, not replaced');
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
      const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'));
      assert.equal(parsed.core.id, 'core-b');
      assert.equal(parsed.former, undefined);
      assert.deepEqual(fs.readdirSync(configDir), ['bootstrap-config.yml']);
      assert.ok(fs.readFileSync(path.join(tlsDir, 'node.key'), 'utf8').includes('PRIVATE KEY'));
    } finally {
      fs.chmodSync(configDir, 0o755);
    }
  });

  it('[APBF2] a config directory this user cannot write and no prepared file: refused before anything is staged', async function () {
    if (typeof process.getuid === 'function' && process.getuid() === 0) this.skip();
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-ro2'));
    const configDir = path.join(tmp, 'config-ro2');
    const tlsDir = path.join(tmp, 'tls-ro2');
    fs.mkdirSync(configDir);
    fs.chmodSync(configDir, 0o555);
    const stagingInTmp = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(applyBundleMod.STAGING_PREFIX)).sort();
    const before = stagingInTmp();
    try {
      await assert.rejects(applyBundleMod.stageBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir }),
        (err) => /cannot write .*bootstrap-config\.yml/.test(err.message) && /the join token is unused/.test(err.message));
      assert.deepEqual(fs.readdirSync(configDir), []);
      assert.equal(fs.existsSync(tlsDir), false);
      assert.deepEqual(stagingInTmp(), before);
    } finally {
      fs.chmodSync(configDir, 0o755);
    }
  });

  it('writes core.nonVoter: true by default (safe-by-default join)', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-nv'));
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config-nv'),
      tlsDir: path.join(tmp, 'tls-nv')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.core.nonVoter, true);
    // identity still written
    assert.equal(parsed.core.id, 'core-b');
  });

  it('omits core.nonVoter when asNonVoter:false (explicit voter join for >=3-core HA)', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-v'));
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config-v'),
      tlsDir: path.join(tmp, 'tls-v'),
      asNonVoter: false
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.core.nonVoter, undefined);
  });

  it('writes letsEncrypt.atRestKey when bundle ships one (v2 bundle)', async () => {
    const ATKEY = 'YS1jbHVzdGVyLXdpZGUtYXQtcmVzdC1rZXktYi02NA==';
    const ca = new ClusterCA({ dir: path.join(tmp, 'issuer-ca') });
    ca.ensure();
    const { certPem, keyPem } = ca.issueNodeCert({
      coreId: 'core-b', ip: '203.0.113.7', hostname: 'core-b.mc.example.com'
    });
    const bundle = Bundle.assemble({
      cluster: {
        domain: 'mc.example.com',
        ackUrl: 'https://core-a.mc.example.com/system/admin/cores/ack',
        joinToken: '0123456789abcdef0123456789abcdef',
        caCertPem: ca.getCACertPem()
      },
      node: {
        id: 'core-b',
        ip: '203.0.113.7',
        hosting: 'us-east-1',
        url: 'https://core-b.mc.example.com',
        certPem,
        keyPem
      },
      platformSecrets: {
        auth: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        letsEncrypt: { atRestKey: ATKEY }
      },
      rqlite: { raftPort: 4002, httpPort: 4001 }
    });
    const armored = BundleEncryption.encrypt(bundle, PASSPHRASE);

    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls')
    });

    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    // certRenewer: false stamped explicitly — the joiner is a materialize-only
    // follower; deriveHostnames uses the explicit false to watch the cluster
    // wildcard instead of the auto-derived per-core hostname.
    assert.deepEqual(parsed.letsEncrypt, { atRestKey: ATKEY, certRenewer: false });
  });

  it('writes platform.piiHmacKey when bundle ships one (v3 bundle)', async () => {
    const PEPPER = 'cGVwcGVyLXBlcHBlci1wZXBwZXItcGVwcGVyLXg9PQ==';
    const ca = new ClusterCA({ dir: path.join(tmp, 'issuer-ca-v3') });
    ca.ensure();
    const { certPem, keyPem } = ca.issueNodeCert({
      coreId: 'core-c', ip: '203.0.113.8', hostname: 'core-c.mc.example.com'
    });
    const bundle = Bundle.assemble({
      cluster: {
        domain: 'mc.example.com',
        ackUrl: 'https://core-a.mc.example.com/system/admin/cores/ack',
        joinToken: '0123456789abcdef0123456789abcdef',
        caCertPem: ca.getCACertPem()
      },
      node: {
        id: 'core-c',
        ip: '203.0.113.8',
        hosting: 'eu-central-1',
        url: 'https://core-c.mc.example.com',
        certPem,
        keyPem
      },
      platformSecrets: {
        auth: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        platform: { piiHmacKey: PEPPER }
      },
      rqlite: { raftPort: 4002, httpPort: 4001 }
    });
    const armored = BundleEncryption.encrypt(bundle, PASSPHRASE);

    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config-v3'),
      tlsDir: path.join(tmp, 'tls-v3')
    });

    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.deepEqual(parsed.platform, { piiHmacKey: PEPPER });
    // letsEncrypt block must NOT be materialized when issuer didn't ship one
    assert.equal(parsed.letsEncrypt, undefined);
  });

  it('[BV44] writes cluster.peerKey, cluster.peerAuth and storages.engines.rqlite.auth.* when the bundle ships them (v4 bundle)', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-v4'), {
      platformSecrets: {
        auth: {
          adminAccessKey: 'admin-key-0123456789abcdef0123',
          filesReadTokenSecret: 'files-secret-0123456789abcdef0'
        },
        cluster: { peerKey: 'a-core-to-core-key-0123456789abcdef', peerAuth: 'signed-only' },
        rqlite: { auth: { username: 'pryv', password: 'an-rqlite-password-0123456789abcdef', enforce: true } }
      }
    });
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v4'), tlsDir: path.join(tmp, 'tls-v4')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.deepEqual(parsed.cluster, {
      discoveryEnabled: true,
      peerKey: 'a-core-to-core-key-0123456789abcdef',
      peerAuth: 'signed-only'
    });
    assert.deepEqual(parsed.storages.engines.rqlite.auth, {
      username: 'pryv', password: 'an-rqlite-password-0123456789abcdef', enforce: true
    });
    // the rest of the rqlite block is unchanged
    assert.equal(parsed.storages.engines.rqlite.url, 'http://localhost:4001');
    assert.equal(parsed.storages.engines.rqlite.tls.verifyClient, true);
    assert.equal(fs.statSync(result.configPath).mode & 0o777, 0o600);

    // An operator override that sets one of them is reported (it would keep winning).
    const configDir = path.join(tmp, 'config-v4-conflict');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'override-config.yml'), 'cluster:\n  peerKey: mine-0123456789abcdef0123456789\n');
    await assert.rejects(applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir: path.join(tmp, 'tls-v4-conflict')
    }), /cluster\.peerKey/);
  });

  it('[BV45] writes no cluster credentials when the bundle has none (DNSless: no cluster block at all)', async () => {
    const ca = new ClusterCA({ dir: path.join(tmp, 'issuer-ca-v4-none') });
    ca.ensure();
    const armored = makeArmoredBundleWithDomain(ca, '', ['203.0.113.5:4002']);
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v4-none'), tlsDir: path.join(tmp, 'tls-v4-none')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.cluster, undefined);
    assert.equal(parsed.storages.engines.rqlite.auth, undefined);
  });

  it('[BV53] writes accountErasure.ledger.hmacKey when the bundle ships one (v5 bundle), nothing otherwise', async () => {
    const LEDGER_KEY = Buffer.alloc(32, 11).toString('base64');
    const auth = { adminAccessKey: 'admin-key-0123456789abcdef0123', filesReadTokenSecret: 'files-secret-0123456789abcdef0' };
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-v5'), { platformSecrets: { auth, accountErasure: { ledger: { hmacKey: LEDGER_KEY } } } });
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v5'), tlsDir: path.join(tmp, 'tls-v5')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.deepEqual(parsed.accountErasure, { ledger: { hmacKey: LEDGER_KEY } });
    const none = makeArmoredBundle(path.join(tmp, 'issuer-ca-v5-none'), { platformSecrets: { auth } });
    const result2 = await applyBundleMod.applyBundle({
      armoredBundle: none, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v5-none'), tlsDir: path.join(tmp, 'tls-v5-none')
    });
    assert.equal(yaml.load(fs.readFileSync(result2.configPath, 'utf8')).accountErasure, undefined);
  });

  it('[BV63] a v6 bundle: the joiner gets auth.keyRoot, passes the issuer\'s key-root check and finds the same ledger rows; none without it', async () => {
    const { keyRootAtBoot } = require('../../src/keys/keyRootGuard.ts');
    const { ledgerKey, userIdHash } = require('../../src/erasureLedger/index.ts');
    const KEY_ROOT = 'the-former-admin-key-of-core-a-0123456789';
    const auth = { adminAccessKey: 'admin-key-0123456789abcdef0123', filesReadTokenSecret: 'files-secret-0123456789abcdef0' };
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-v6'), { platformSecrets: { auth: { ...auth, keyRoot: KEY_ROOT } } });
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v6'), tlsDir: path.join(tmp, 'tls-v6')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.auth.keyRoot, KEY_ROOT);
    // The issuing core (another admin key, the same root) wrote the check row; the joiner passes it.
    const rows = new Map();
    const kv = {
      getPlatformKv: async (k) => rows.get(k) ?? null,
      setPlatformKvIfAbsent: async (k, v) => { if (rows.has(k)) return false; rows.set(k, v); return true; }
    };
    const configOf = (values) => ({ get: (key) => key.split(':').reduce((n, s) => (n == null ? undefined : n[s]), values) });
    const issuer = configOf({ auth: { adminAccessKey: 'a-rotated-admin-key-of-core-a-0123', keyRoot: KEY_ROOT } });
    const joiner = configOf(parsed);
    const noop = () => {};
    await keyRootAtBoot({ kv, config: issuer, coreId: 'core-a', log: noop, warn: noop });
    const status = await keyRootAtBoot({ kv, config: joiner, coreId: 'core-b', log: noop, warn: noop });
    assert.equal(status.state, 'match');
    assert.equal(userIdHash(ledgerKey(joiner), 'user-1'), userIdHash(ledgerKey(issuer), 'user-1'));
    const none = makeArmoredBundle(path.join(tmp, 'issuer-ca-v6-none'), { platformSecrets: { auth } });
    const result2 = await applyBundleMod.applyBundle({
      armoredBundle: none, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v6-none'), tlsDir: path.join(tmp, 'tls-v6-none')
    });
    assert.equal('keyRoot' in yaml.load(fs.readFileSync(result2.configPath, 'utf8')).auth, false);
  });

  it('[KRCJ] a v7 bundle: the joiner gets auth.keyRootPrevious and the pinned TOTP and identity keys, and reads what the issuer wrote under them', async () => {
    const { resolveIdentityKey } = require('../../src/autoDeletion/state.ts');
    const { encryptJson, decryptJson } = require('../../src/acme/AtRestEncryption.ts');
    const KEY_ROOT = 'the-key-root-of-core-a-0123456789abcdef';
    const PREVIOUS = 'the-previous-root-of-core-a-0123456789';
    const TOTP = Buffer.alloc(32, 7).toString('base64');
    const IDENTITY = Buffer.alloc(32, 8).toString('base64');
    const auth = { adminAccessKey: 'admin-key-0123456789abcdef0123', filesReadTokenSecret: 'files-secret-0123456789abcdef0' };
    const armored = makeArmoredBundle(path.join(tmp, 'issuer-ca-v7'), {
      platformSecrets: {
        auth: { ...auth, keyRoot: KEY_ROOT, keyRootPrevious: PREVIOUS },
        mfa: { totpSecretsKey: TOTP },
        account: { transferIdentitySecretsKey: IDENTITY }
      }
    });
    const result = await applyBundleMod.applyBundle({
      armoredBundle: armored, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v7'), tlsDir: path.join(tmp, 'tls-v7')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.auth.keyRoot, KEY_ROOT);
    assert.equal(parsed.auth.keyRootPrevious, PREVIOUS);
    assert.equal(parsed.services.mfa.methods.totp.secretsKey, TOTP);
    assert.equal(parsed.account.autoDeletion.transfer.identitySecretsKey, IDENTITY);
    // An identity sealed by the issuer under the pinned key opens on the joiner.
    const sealed = encryptJson({ name: 'Bea' }, resolveIdentityKey(IDENTITY, KEY_ROOT), 'transfer-identity:u-1');
    const joinerKey = resolveIdentityKey(parsed.account.autoDeletion.transfer.identitySecretsKey, parsed.auth.keyRoot);
    assert.deepEqual(decryptJson(sealed, joinerKey, 'transfer-identity:u-1'), { name: 'Bea' });
    // Without the fields: none of the settings.
    const none = makeArmoredBundle(path.join(tmp, 'issuer-ca-v7-none'), { platformSecrets: { auth: { ...auth, keyRoot: KEY_ROOT } } });
    const result2 = await applyBundleMod.applyBundle({
      armoredBundle: none, passphrase: PASSPHRASE, configDir: path.join(tmp, 'config-v7-none'), tlsDir: path.join(tmp, 'tls-v7-none')
    });
    const parsed2 = yaml.load(fs.readFileSync(result2.configPath, 'utf8'));
    assert.equal('keyRootPrevious' in parsed2.auth, false);
    assert.equal(parsed2.services, undefined);
    assert.equal(parsed2.account, undefined);
  });

  it('omits dnsLess override when bundle has no domain (DNSless multi-core)', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'ca'), {
      cluster: {
        domain: '',
        ackUrl: 'https://core-a.example.com/system/admin/cores/ack',
        joinToken: '0123456789abcdef0123456789abcdef',
        caCertPem: '__placeholder__'
      }
    });
    // The placeholder above won't pass Bundle.validate — fall back to a real CA.
    const ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    const realArmored = makeArmoredBundleWithDomain(ca, '', ['203.0.113.5:4002']);

    const result = await applyBundleMod.applyBundle({
      armoredBundle: realArmored,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.dnsLess, undefined);
    assert.equal(parsed.dns, undefined);
    // DNSless multi-core: peers find each other via explicit core.url, so
    // rqlited does NOT need DNS-based peer discovery: it joins through the
    // issuing core's Raft address the bundle carries.
    assert.equal(parsed.cluster, undefined);
    assert.deepEqual(parsed.storages.engines.rqlite.joinAddresses, ['203.0.113.5:4002']);
    // Bundle had no node.hosting → pruneNull dropped it from override.core.
    assert.equal(parsed.core.hosting, undefined);
    // No platformSecrets.letsEncrypt in this bundle either.
    assert.equal(parsed.letsEncrypt, undefined);
    // armored unused — keep referenced so lint doesn't complain
    assert.ok(armored.length > 0);
  });

  it('[DLJN6] a bundle without dns.domain nor Raft join address is refused before anything is written, unless the operator gives a join path', async () => {
    const ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    const armored = makeArmoredBundleWithDomain(ca, '');
    const configDir = path.join(tmp, 'config');
    const tlsDir = path.join(tmp, 'tls');
    await assert.rejects(
      applyBundleMod.stageBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir }),
      (err) => /could not join the platform's Raft cluster/.test(err.message) &&
        /storages\.engines\.rqlite\.joinAddresses/.test(err.message) && /the join token is unused/.test(err.message));
    assert.equal(fs.existsSync(configDir), false, 'nothing written');
    assert.equal(fs.existsSync(tlsDir), false, 'nothing written');

    // The operator's own join path: accepted, and kept (the bundle sets none).
    for (const rqlite of [{ joinAddresses: ['203.0.113.5:4002'] }, { external: true }]) {
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, 'override-config.yml'), yaml.dump({ storages: { engines: { rqlite } } }));
      const result = await applyBundleMod.applyBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir });
      const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
      assert.equal(parsed.storages.engines.rqlite.joinAddresses, undefined, JSON.stringify(rqlite));
    }

    // Pure check, both shapes the bundle can carry.
    const dnsBundle = { cluster: { domain: 'mc.example.com' }, rqlite: {} };
    assert.equal(applyBundleMod.raftJoinPathProblem(dnsBundle, null), null);
    assert.equal(applyBundleMod.raftJoinPathProblem({ cluster: { domain: '' }, rqlite: { joinAddresses: ['10.0.0.5:4002'] } }, null), null);
    assert.match(applyBundleMod.raftJoinPathProblem({ cluster: { domain: '' }, rqlite: {} }, { storages: { engines: { rqlite: { joinAddresses: [] } } } }),
      /could not join/);
  });

  it('[DLJN7] a bundle with a dns.domain writes the discovery settings, never the join addresses', async () => {
    const ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    const result = await applyBundleMod.applyBundle({
      armoredBundle: makeArmoredBundleWithDomain(ca, 'mc.example.com', ['203.0.113.5:4002']),
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls')
    });
    const parsed = yaml.load(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(parsed.cluster.discoveryEnabled, true);
    assert.equal(parsed.storages.engines.rqlite.joinAddresses, undefined);
  });

  it('throws on wrong passphrase (decryption fails)', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'ca'));
    await assert.rejects(
      applyBundleMod.applyBundle({
        armoredBundle: armored,
        passphrase: 'wrong',
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls')
      }),
      /authentication failed/
    );
    // Side-effect check: TLS dir not created on failure (we only create after decrypt)
    assert.equal(fs.existsSync(path.join(tmp, 'tls')), false);
  });

  it('throws on tampered ciphertext', async () => {
    const armored = makeArmoredBundle(path.join(tmp, 'ca'));
    // Flip a byte inside the b64 payload (between the armor markers) so
    // GCM auth fails. Replacing a single char inside the armor lines is
    // enough — base64 decoding still produces something that round-trips
    // to the wrong plaintext, then GCM rejects.
    const lines = armored.split('\n');
    // first content line is index 1 (0 is the BEGIN marker)
    lines[1] = lines[1].replace(/^./, c => c === 'A' ? 'B' : 'A');
    const tampered = lines.join('\n');
    await assert.rejects(
      applyBundleMod.applyBundle({
        armoredBundle: tampered,
        passphrase: PASSPHRASE,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls')
      }),
      /authentication failed|tampered|envelope|invalid/
    );
  });

  it('rejects missing required arguments', async () => {
    await assert.rejects(applyBundleMod.applyBundle({}), /armoredBundle is required/);
    await assert.rejects(
      applyBundleMod.applyBundle({ armoredBundle: 'x' }),
      /passphrase is required/
    );
    await assert.rejects(
      applyBundleMod.applyBundle({ armoredBundle: 'x', passphrase: 'y' }),
      /configDir is required/
    );
  });

  describe('sha256Fingerprint()', () => {
    it('matches openssl x509 -fingerprint -sha256', () => {
      const ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
      ca.ensure();
      const { certPem } = ca.issueNodeCert({ coreId: 'core-b', ip: '1.1.1.1' });
      const ours = applyBundleMod.sha256Fingerprint(certPem);

      const certPath = path.join(tmp, 'cert.pem');
      fs.writeFileSync(certPath, certPem);
      const opensslOut = execFileSync('openssl',
        ['x509', '-noout', '-fingerprint', '-sha256', '-in', certPath]).toString();
      const expected = opensslOut.split('=')[1].trim();
      assert.equal(ours, expected);
    });
  });
});

describe('[APGR] a version 8 bundle: staging with this core\'s key, the checks of the grant', function () {
  this.timeout(20_000);
  const crypto = require('node:crypto');
  const NodeKey = require('../../src/bootstrap/NodeKey.ts');
  const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
  let tmp, ca;
  const SECRETS = { auth: { adminAccessKey: 'admin-key-0123456789abcdef0123', filesReadTokenSecret: 'files-secret-0123456789abcdef0' } };

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { this.skip(); }
  });
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-apply8-'));
    ca = new ClusterCA({ dir: path.join(tmp, 'ca') });
    ca.ensure();
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const requestBundle = () => Bundle.assembleRequest({
    cluster: { domain: 'mc.example.com', joinUrl: 'https://core-a.mc.example.com/system/admin/cores/join', joinToken: JoinGrant.newJoinToken().token, caCertPem: ca.getCACertPem() },
    node: { id: 'core-b', ip: '203.0.113.7' },
    rqlite: { raftPort: 4002, httpPort: 4001 }
  });

  it('[APGR1] staging generates the node key (0600) and a request for it; nothing reaches the TLS directory before a grant; applyBundle refuses the bundle', async () => {
    const armored = BundleEncryption.encrypt(requestBundle(), PASSPHRASE);
    const configDir = path.join(tmp, 'config');
    const tlsDir = path.join(tmp, 'tls');
    const staged = await applyBundleMod.stageBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir });
    assert.equal(staged.kind, 'request');
    assert.equal(staged.joinUrl, 'https://core-a.mc.example.com/system/admin/cores/join');
    const keyPath = path.join(staged.stagingDir, 'node.key');
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(staged.stagingDir).mode & 0o777, 0o700);
    const check = NodeKey.checkRequest(staged.csrPem, { coreId: 'core-b' });
    assert.equal(check.ok, true);
    assert.equal(check.keyHash, NodeKey.publicKeyHash(crypto.createPublicKey(fs.readFileSync(keyPath, 'utf8'))), 'the request is for the staged key');
    assert.deepEqual(fs.readdirSync(staged.stagingDir), ['node.key']);
    assert.equal(fs.existsSync(tlsDir), false);
    assert.throws(() => staged.commit(), /no join grant was applied: nothing to commit/);
    staged.discard();
    assert.equal(fs.existsSync(configDir), false);
    await assert.rejects(applyBundleMod.applyBundle({ armoredBundle: armored, passphrase: PASSPHRASE, configDir, tlsDir }),
      /a version 8 bundle is applied through its join request/);
    assert.equal(fs.existsSync(configDir), false);
    assert.equal(fs.existsSync(tlsDir), false);
  });

  it('[APGR2] checkGrant refuses each defect of the answer; a sound one gives the certificate and the secrets', () => {
    const bundle = requestBundle();
    const { keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const signed = ca.signCsr({ csrPem, coreId: 'core-b', ip: '203.0.113.7', hostname: 'core-b.mc.example.com', days: 30 });
    const good = { certPem: signed.certPem, caCertPem: ca.getCACertPem(), secretsVersion: 7, platformSecrets: SECRETS };
    const ok = applyBundleMod.checkGrant({ grant: good, bundle, keyPem });
    assert.equal(ok.certPem, signed.certPem);
    assert.deepEqual(ok.platformSecrets, SECRETS);

    const other = new ClusterCA({ dir: path.join(tmp, 'other-ca') });
    other.ensure();
    const otherKey = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const forOtherKey = ca.signCsr({ csrPem: otherKey.csrPem, coreId: 'core-b', days: 30 }).certPem;
    const fromOtherCa = other.signCsr({ csrPem, coreId: 'core-b', days: 30 }).certPem;
    const coreC = NodeKey.createKeyAndRequest({ coreId: 'core-c' });
    const forCoreC = ca.signCsr({ csrPem: coreC.csrPem, coreId: 'core-c', days: 30 }).certPem;
    const cert = new crypto.X509Certificate(signed.certPem);
    const refusals = [
      [{ grant: null }, /the answer is not an object/],
      [{ grant: { ...good, certPem: undefined } }, /carries no node certificate/],
      [{ grant: { ...good, certPem: 'nope' } }, /the node certificate cannot be read/],
      [{ grant: { ...good, certPem: fromOtherCa } }, /not issued by the cluster CA of the bundle/],
      [{ grant: { ...good, certPem: forCoreC }, keyPem: coreC.keyPem }, /not for core core-b \(subject CN=core-c\)/],
      [{ grant: { ...good, certPem: forOtherKey } }, /not for the key this core generated/],
      [{ grant: good, now: Date.parse(cert.validFrom) - 6 * 60 * 1000 }, /not valid now/],
      [{ grant: good, now: Date.parse(cert.validTo) + 1000 }, /not valid now/],
      [{ grant: { ...good, caCertPem: other.getCACertPem() } }, /names another cluster CA than the bundle/],
      [{ grant: { ...good, secretsVersion: 9 } }, /platform secrets of version 9: this binary knows versions 1 to 8/],
      [{ grant: { ...good, secretsVersion: undefined } }, /platform secrets of version undefined/],
      [{ grant: { ...good, platformSecrets: { auth: { adminAccessKey: 'x' } } } }, /join grant refused: platformSecrets\.auth\.filesReadTokenSecret is required/],
      [{ grant: { ...good, secretsVersion: 6, platformSecrets: { ...SECRETS, mfa: { totpSecretsKey: Buffer.alloc(32, 1).toString('base64') } } } }, /a version 6 bundle carries a field of version 7/]
    ];
    for (const [over, re] of refusals) {
      assert.throws(() => applyBundleMod.checkGrant({ bundle, keyPem, ...over }), re, String(re));
    }
    // A start of validity a little ahead (the CA holder's clock) is accepted.
    assert.ok(applyBundleMod.checkGrant({ grant: good, bundle, keyPem, now: Date.parse(cert.validFrom) - 60 * 1000 }));
  });

  it('[ARKJ2] checkGrant: letsEncrypt.atRestKeyPrevious is accepted in secrets of version 8 only, base64 of 32 bytes, other than letsEncrypt.atRestKey', () => {
    const bundle = requestBundle();
    const { keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const certPem = ca.signCsr({ csrPem, coreId: 'core-b', days: 30 }).certPem;
    const AT_REST = Buffer.alloc(32, 7).toString('base64');
    const PREVIOUS = Buffer.alloc(32, 8).toString('base64');
    const grantWith = (letsEncrypt, secretsVersion = 8) => ({ certPem, secretsVersion, platformSecrets: { ...SECRETS, letsEncrypt } });
    const ok = applyBundleMod.checkGrant({ grant: grantWith({ atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS }), bundle, keyPem });
    assert.deepEqual(ok.platformSecrets.letsEncrypt, { atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS });
    const refusals = [
      [grantWith({ atRestKey: AT_REST, atRestKeyPrevious: PREVIOUS }, 7), /secrets of version 7 carry no platformSecrets\.letsEncrypt\.atRestKeyPrevious \(a field of version 8\)/],
      [grantWith({ atRestKey: AT_REST, atRestKeyPrevious: 'short' }), /letsEncrypt\.atRestKeyPrevious must be base64 of 32 bytes/],
      [grantWith({ atRestKey: AT_REST, atRestKeyPrevious: 42 }), /letsEncrypt\.atRestKeyPrevious must be base64 of 32 bytes/],
      [grantWith({ atRestKey: AT_REST, atRestKeyPrevious: AT_REST }), /letsEncrypt\.atRestKeyPrevious must differ from platformSecrets\.letsEncrypt\.atRestKey/],
      [grantWith({ atRestKeyPrevious: PREVIOUS }), /letsEncrypt\.atRestKey must be a non-empty string/]
    ];
    for (const [grant, re] of refusals) {
      assert.throws(() => applyBundleMod.checkGrant({ grant, bundle, keyPem }), re, String(re));
    }
  });

  it('[BECU1] the grant\'s caUrl (where the core renews its certificate) is kept when it is an http(s) URL without credentials, else dropped', () => {
    const bundle = requestBundle();
    const { keyPem, csrPem } = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
    const good = { certPem: ca.signCsr({ csrPem, coreId: 'core-b', days: 30 }).certPem, secretsVersion: 7, platformSecrets: SECRETS };
    assert.equal(applyBundleMod.checkGrant({ grant: good, bundle, keyPem }).caUrl, null);
    assert.equal(applyBundleMod.checkGrant({ grant: { ...good, caUrl: 'https://core-a.mc.example.com//' }, bundle, keyPem }).caUrl, 'https://core-a.mc.example.com');
    for (const bad of ['https://u:p@core-a.example.com', 'ftp://core-a.example.com', 'not a url', 7, 'https://x/' + 'a'.repeat(3000)]) {
      assert.equal(applyBundleMod.checkGrant({ grant: { ...good, caUrl: bad }, bundle, keyPem }).caUrl, null, String(bad).slice(0, 40));
    }
  });

  it('[APGR3] applying a bundle of the earlier form removes a renewals.json left by an earlier join by request (its key came in the bundle)', async () => {
    const tlsDir = path.join(tmp, 'tls');
    fs.mkdirSync(tlsDir);
    fs.writeFileSync(path.join(tlsDir, 'renewals.json'), applyBundleMod.renewalsText({ keyGeneratedHere: true, chain: [] }));
    await applyBundleMod.applyBundle({ armoredBundle: makeArmoredBundle(path.join(tmp, 'ca')), passphrase: PASSPHRASE, configDir: path.join(tmp, 'config'), tlsDir });
    assert.equal(fs.existsSync(path.join(tlsDir, 'renewals.json')), false);
    assert.equal(applyBundleMod.readRenewals(tlsDir), null);
  });
});

function makeArmoredBundleWithDomain (ca, domain, joinAddresses = null) {
  ca.ensure();
  const { certPem, keyPem } = ca.issueNodeCert({ coreId: 'core-b', ip: '203.0.113.7' });
  const bundle = Bundle.assemble({
    cluster: {
      domain,
      ackUrl: 'https://core-a.example.com/system/admin/cores/ack',
      joinToken: '0123456789abcdef0123456789abcdef',
      caCertPem: ca.getCACertPem()
    },
    node: { id: 'core-b', ip: '203.0.113.7', certPem, keyPem },
    platformSecrets: {
      auth: {
        adminAccessKey: 'admin-key-0123456789abcdef0123',
        filesReadTokenSecret: 'files-secret-0123456789abcdef0'
      }
    },
    rqlite: { raftPort: 4002, httpPort: 4001, joinAddresses }
  });
  return BundleEncryption.encrypt(bundle, PASSPHRASE);
}
