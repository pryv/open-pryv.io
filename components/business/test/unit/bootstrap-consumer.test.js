/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for the bootstrap consumer driver.
 *
 * Round-trips a real bundle through `consume()` with an injected fake
 * httpClient so we can assert the ack POST payload + the side effects on
 * disk (bootstrap-config.yml, TLS files, bundle file deleted on success).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ClusterCA = require('../../src/bootstrap/ClusterCA.ts').default;
const Bundle = require('../../src/bootstrap/Bundle.ts');
const BundleEncryption = require('../../src/bootstrap/BundleEncryption.ts');
const consumer = require('../../src/bootstrap/consumer.ts');

// The clock-skew probe is covered by [CKBJ]/[CKPB]; keep it off the network here.
const consume = (opts) => consumer.consume({ clockSkewSeconds: 0, ...opts });

const PASSPHRASE = 'pass-9876';

// `coreId` and `file` vary the bundle; every bundle of a `tmp` is issued by the same CA.
function writeBundle (tmp, ackUrl = 'https://core-a.mc.example.com/system/admin/cores/ack', { coreId = 'core-b', file = 'bundle.age' } = {}) {
  const ca = new ClusterCA({ dir: path.join(tmp, 'issuer-ca') });
  ca.ensure();
  const { certPem, keyPem } = ca.issueNodeCert({
    coreId, ip: '203.0.113.7', hostname: coreId + '.mc.example.com'
  });
  const bundle = Bundle.assemble({
    cluster: {
      domain: 'mc.example.com',
      ackUrl,
      joinToken: '0123456789abcdef0123456789abcdef',
      caCertPem: ca.getCACertPem()
    },
    node: {
      id: coreId,
      ip: '203.0.113.7',
      hosting: 'us-east-1',
      url: 'https://' + coreId + '.mc.example.com',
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
  });
  const armored = BundleEncryption.encrypt(bundle, PASSPHRASE);
  const bundlePath = path.join(tmp, file);
  fs.writeFileSync(bundlePath, armored);
  return { bundlePath, caCertPem: ca.getCACertPem(), armored };
}

describe('[BOOTSTRAPCONSUMER] consumer.consume', function () {
  this.timeout(20_000);

  let tmp;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      console.log('  skipping: openssl not available');
      this.skip();
    }
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-consume-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('happy path: applies bundle, posts ack with bundled CA pinned, deletes bundle', async () => {
    const { bundlePath, caCertPem } = writeBundle(tmp);
    const calls = [];
    const fakeClient = async (url, body, ca) => {
      calls.push({ url, body, ca });
      return { statusCode: 200, body: { ok: true, cluster: { cores: [{ id: 'core-a' }, { id: 'core-b' }] } } };
    };

    const result = await consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls'),
      httpClient: fakeClient,
      log: () => {}
    });

    assert.equal(result.coreId, 'core-b');
    assert.equal(result.bundleDeleted, true);
    assert.equal(fs.existsSync(bundlePath), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://core-a.mc.example.com/system/admin/cores/ack');
    assert.equal(calls[0].body.coreId, 'core-b');
    assert.equal(calls[0].body.token, '0123456789abcdef0123456789abcdef');
    assert.match(calls[0].body.tlsFingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.equal(calls[0].ca, caCertPem);

    // Override file written and reachable
    assert.ok(fs.existsSync(result.configPath));
    assert.ok(fs.existsSync(result.tlsPaths.caFile));
  });

  it('trustSystemCa drops the cluster-CA pin on the ack POST', async () => {
    const { bundlePath } = writeBundle(tmp);
    const calls = [];
    const fakeClient = async (url, body, ca) => {
      calls.push({ url, body, ca });
      return { statusCode: 200, body: { ok: true, cluster: { cores: [] } } };
    };

    const result = await consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls'),
      httpClient: fakeClient,
      trustSystemCa: true,
      log: () => {}
    });

    assert.equal(result.coreId, 'core-b');
    assert.equal(calls.length, 1);
    // No cluster CA pinned — defaultHttpClient falls back to the system store.
    assert.ok(!calls[0].ca, 'expected falsy ca when trustSystemCa is set');
  });

  it('throws and does NOT delete bundle when ack returns non-200', async () => {
    const { bundlePath } = writeBundle(tmp);
    const fakeClient = async () => ({ statusCode: 401, body: { error: { id: 'token-invalid' } } });

    await assert.rejects(
      consume({
        bundlePath,
        passphrase: PASSPHRASE,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        httpClient: fakeClient,
        log: () => {}
      }),
      /ack failed: HTTP 401/
    );
    // Bundle stays so the operator can investigate / rotate
    assert.equal(fs.existsSync(bundlePath), true);
  });

  it('reads passphrase from --bootstrap-passphrase-file', async () => {
    const { bundlePath } = writeBundle(tmp);
    const passphraseFile = path.join(tmp, 'pass.txt');
    fs.writeFileSync(passphraseFile, PASSPHRASE + '\n'); // trailing newline must be stripped
    const fakeClient = async () => ({ statusCode: 200, body: { ok: true, cluster: { cores: [] } } });

    const result = await consume({
      bundlePath,
      passphraseFile,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls'),
      httpClient: fakeClient,
      log: () => {}
    });
    assert.equal(result.coreId, 'core-b');
  });

  it('rejects when neither passphrase nor passphraseFile is given', async () => {
    const { bundlePath } = writeBundle(tmp);
    await assert.rejects(
      consume({
        bundlePath,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        httpClient: async () => ({ statusCode: 200, body: {} }),
        log: () => {}
      }),
      /passphrase/
    );
  });

  it('rejects when bundle file is missing', async () => {
    await assert.rejects(
      consume({
        bundlePath: path.join(tmp, 'nope.age'),
        passphrase: PASSPHRASE,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        log: () => {}
      }),
      /bundle file not found at .*no bundle applied by an earlier --bootstrap is in place/
    );
  });

  it('[BSRS1] a restart after an applied bundle (bundle gone, files in place) goes on without a second ack; anything missing is refused', async () => {
    const { bundlePath } = writeBundle(tmp);
    const calls = [];
    const fakeClient = async (url, body) => {
      calls.push(url);
      return { statusCode: 200, body: { ok: true, cluster: { cores: [] } } };
    };
    const configDir = path.join(tmp, 'config');
    const tlsDir = path.join(tmp, 'tls');
    const opts = { bundlePath, passphraseFile: path.join(tmp, 'no-such-passphrase'), configDir, tlsDir, httpClient: fakeClient };
    const first = await consume({ ...opts, passphraseFile: undefined, passphrase: PASSPHRASE, log: () => {} });
    assert.equal(first.bundleDeleted, true);
    const configBefore = fs.readFileSync(first.configPath, 'utf8');

    // The supervisor restarts the container with the same command (the join failed, say).
    const logs = [];
    const again = await consume({ ...opts, log: (m) => logs.push(m) });
    assert.equal(again.alreadyApplied, true);
    assert.equal(again.coreId, 'core-b');
    assert.equal(again.configPath, first.configPath);
    assert.deepEqual(again.tlsPaths, first.tlsPaths);
    assert.equal(calls.length, 1, 'no second ack');
    assert.match(logs.join('\n'), /already holds the bundle an earlier --bootstrap applied \(core core-b/);
    assert.equal(fs.readFileSync(first.configPath, 'utf8'), configBefore, 'nothing rewritten');

    // Not applied after all: each missing piece keeps the refusal.
    const refused = async (re) => assert.rejects(consume({ ...opts, log: () => {} }), re);
    const nodeCert = fs.readFileSync(first.tlsPaths.certFile);
    fs.rmSync(first.tlsPaths.certFile);
    await refused(/bundle file not found at .*no bundle applied by an earlier --bootstrap is in place on this core \(the TLS files of/);
    // A node certificate of another core id, from another CA.
    const otherCa = new ClusterCA({ dir: path.join(tmp, 'other-ca') });
    otherCa.ensure();
    fs.writeFileSync(first.tlsPaths.certFile, otherCa.issueNodeCert({ coreId: 'core-x' }).certPem);
    await refused(/is not the node certificate of core core-b issued by/);
    fs.writeFileSync(first.tlsPaths.certFile, nodeCert);
    fs.writeFileSync(first.configPath, configBefore.replace(/^# Written by[^\n]*\n/, ''));
    await refused(/was not written by --bootstrap/);
    fs.rmSync(first.configPath);
    await refused(/bootstrap-config\.yml cannot be read \(ENOENT\)/);
    assert.equal(calls.length, 1);
  });

  describe('a restart is bound to the bundle that was applied', function () {
    let calls, configDir, tlsDir;
    const ack = async (url) => {
      calls.push(url);
      return { statusCode: 200, body: { ok: true, cluster: { cores: [] } } };
    };
    // The first start: the bundle applied, its file deleted.
    async function firstJoin (bundleOpts = {}) {
      const written = writeBundle(tmp, undefined, bundleOpts);
      // The bundle file's bytes, kept: the first start deletes it.
      fs.copyFileSync(written.bundlePath, path.join(tmp, 'bundle.copy'));
      const first = await consume({ bundlePath: written.bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} });
      return { ...written, first, configText: fs.readFileSync(first.configPath, 'utf8'), nodeCert: fs.readFileSync(first.tlsPaths.certFile, 'utf8') };
    }
    beforeEach(() => {
      calls = [];
      configDir = path.join(tmp, 'config');
      tlsDir = path.join(tmp, 'tls');
    });

    it('[BSRS2] the header records the bundle file and the node certificate; a restart naming another (missing) bundle file is refused', async () => {
      const { bundlePath, first, configText } = await firstJoin();
      const fingerprint = new crypto.X509Certificate(fs.readFileSync(first.tlsPaths.certFile)).fingerprint256;
      assert.ok(configText.includes('\n# Applied bundle file: ' + JSON.stringify(path.resolve(bundlePath)) + '\n'), configText);
      assert.ok(configText.includes('\n# Node certificate SHA-256: ' + fingerprint + '\n'), configText);
      const fileHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'bundle.copy'))).digest('hex');
      assert.ok(configText.includes('\n# Applied bundle file SHA-256: ' + fileHash + '\n'), configText);
      const other = path.join(tmp, 'new-bundle.age');
      await assert.rejects(consume({ bundlePath: other, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
        (err) => err.message.includes(`bundle file not found at ${other}`) &&
          err.message.includes(`applied from ${path.resolve(bundlePath)} (core core-b), not one from this path`) &&
          /start without --bootstrap/.test(err.message));
      assert.equal(calls.length, 1, 'no second ack');
      assert.equal(fs.readFileSync(first.configPath, 'utf8'), configText, 'nothing rewritten');
      // The same file, named by a relative path, is the same bundle.
      const relative = path.relative(process.cwd(), bundlePath);
      const again = await consume({ bundlePath: relative, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} });
      assert.equal(again.alreadyApplied, true);
    });

    it('[BSRS3] a node certificate of the same core and CA other than the one the apply installed is refused', async () => {
      const { bundlePath, first } = await firstJoin();
      // A re-join whose commit stopped after the TLS files: the earlier file, a re-issued certificate.
      const reissued = new ClusterCA({ dir: path.join(tmp, 'issuer-ca') }).issueNodeCert({ coreId: 'core-b' }).certPem;
      fs.writeFileSync(first.tlsPaths.certFile, reissued);
      await assert.rejects(consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
        /no bundle applied by an earlier --bootstrap is in place on this core \(.*node\.crt is not the node certificate the --bootstrap that wrote .*bootstrap-config\.yml installed \(SHA-256 recorded/);
      assert.equal(calls.length, 1);
    });

    it('[BSRS4] a file written before the bundle was recorded is accepted on its files alone, whatever the path', async () => {
      const { first, configText } = await firstJoin();
      fs.writeFileSync(first.configPath, configText.replace(/^# (Applied bundle file|Applied bundle file SHA-256|Node certificate SHA-256): [^\n]*\n/gm, ''));
      const logs = [];
      const again = await consume({ bundlePath: path.join(tmp, 'any.age'), passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: (m) => logs.push(m) });
      assert.equal(again.alreadyApplied, true);
      assert.match(logs.join('\n'), /records no bundle \(written by an earlier release\)/);
      assert.equal(calls.length, 1);
      // A recorded line that cannot be read is not taken for a missing one.
      fs.writeFileSync(first.configPath, configText.replace(/^# Node certificate SHA-256: [^\n]*$/m, '# Node certificate SHA-256: nope'));
      await assert.rejects(consume({ bundlePath: path.join(tmp, 'any.age'), passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
        /the recorded node certificate fingerprint cannot be read/);
      fs.writeFileSync(first.configPath, configText.replace(/^# Applied bundle file SHA-256: [^\n]*$/m, '# Applied bundle file SHA-256: nope'));
      await assert.rejects(consume({ bundlePath: path.join(tmp, 'any.age'), passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
        /the recorded bundle file SHA-256 cannot be read/);
    });

    it('[BSRO1] the applied bundle still on disk (it could not be deleted) goes on without a second ack and is deleted if it can be', async () => {
      const { bundlePath, armored, first, configText } = await firstJoin();
      fs.writeFileSync(bundlePath, armored);
      const passphraseFile = path.join(tmp, 'pass.txt');
      fs.writeFileSync(passphraseFile, PASSPHRASE);
      const logs = [];
      const again = await consume({ bundlePath, passphraseFile, configDir, tlsDir, httpClient: ack, log: (m) => logs.push(m) });
      assert.equal(again.alreadyApplied, true);
      assert.equal(again.coreId, 'core-b');
      assert.equal(again.bundleDeleted, true);
      assert.equal(fs.existsSync(bundlePath), false);
      assert.equal(calls.length, 1, 'no second ack');
      assert.equal(fs.readFileSync(first.configPath, 'utf8'), configText, 'nothing rewritten');
      assert.match(logs.join('\n'), /is the one an earlier --bootstrap applied: this core already holds it \(core core-b, the same bundle file\)/);
    });

    it('[BSRO5] the applied bundle on a read-only mount, its passphrase file gone: told apart by its recorded hash, the start goes on with a warning, no ack', async () => {
      const { bundlePath, armored, first, configText } = await firstJoin();
      fs.writeFileSync(bundlePath, armored);
      // A read-only mount, whoever runs the test (root included).
      const unlinkSync = fs.unlinkSync;
      fs.unlinkSync = (p) => {
        if (p === bundlePath) throw Object.assign(new Error(`EROFS: read-only file system, unlink '${p}'`), { code: 'EROFS' });
        return unlinkSync(p);
      };
      const logs = [];
      try {
        const again = await consume({ bundlePath, passphraseFile: path.join(tmp, 'deleted-pass.txt'), configDir, tlsDir, httpClient: ack, log: (m) => logs.push(m) });
        assert.equal(again.alreadyApplied, true);
        assert.equal(again.bundleDeleted, false);
      } finally {
        fs.unlinkSync = unlinkSync;
      }
      assert.equal(fs.existsSync(bundlePath), true);
      assert.equal(calls.length, 1, 'no second ack');
      assert.equal(fs.readFileSync(first.configPath, 'utf8'), configText, 'nothing rewritten');
      assert.match(logs.join('\n'), /the same bundle file/);
      assert.match(logs.join('\n'), /could not delete bundle file .*EROFS.*remove it from this host \(or from the mount it comes from\)/);
    });

    it('[BSKP1] a move that fails after the accepted ack keeps its staging directory, marked; a restart keeps it, names it in its refusal, and still removes an unmarked one', async () => {
      const { bundlePath } = writeBundle(tmp);
      const configPath = path.join(configDir, 'bootstrap-config.yml');
      const isStaging = (n) => n.startsWith('.bootstrap-staging-');
      // The last move of the commit fails (the TLS files are already in place).
      const renameSync = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === configPath) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
        return renameSync(from, to);
      };
      let firstError;
      try {
        await assert.rejects(consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }), (err) => {
          firstError = err;
          return /ack accepted \(the join token is spent\) but moving the staged files into place failed: EIO/.test(err.message);
        });
      } finally {
        fs.renameSync = renameSync;
      }
      const names = fs.readdirSync(configDir).filter(isStaging);
      assert.equal(names.length, 1);
      const kept = path.join(configDir, names[0]);
      assert.ok(firstError.message.includes(kept + ' (kept by later runs)'), firstError.message);
      assert.match(fs.readFileSync(path.join(kept, 'COMMIT-FAILED'), 'utf8'), /moving these files into place failed: EIO/);
      assert.ok(fs.existsSync(path.join(kept, 'bootstrap-config.yml')));
      assert.equal(fs.existsSync(configPath), false);
      assert.equal(fs.existsSync(bundlePath), true, 'not deleted: the move did not complete');

      // An unmarked leftover of an interrupted run beside it.
      const stale = path.join(configDir, '.bootstrap-staging-stale');
      fs.mkdirSync(stale);
      fs.writeFileSync(path.join(stale, 'node.key'), 'stale');
      // The supervisor restarts the same command: the token is spent, the ack refused.
      const refuse = async (url) => {
        calls.push(url);
        return { statusCode: 401, body: { error: { id: 'ack-refused' } } };
      };
      await assert.rejects(consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: refuse, log: () => {} }),
        (err) => /ack failed: HTTP 401/.test(err.message) && err.message.includes(`they are kept in ${kept} (see the COMMIT-FAILED file`) &&
          /delete that directory, then start the core without --bootstrap/.test(err.message));
      assert.equal(calls.length, 2);
      assert.ok(fs.existsSync(path.join(kept, 'bootstrap-config.yml')), 'the marked directory is kept');
      assert.equal(fs.existsSync(stale), false, 'the unmarked one is removed');
      assert.deepEqual(fs.readdirSync(configDir).filter(isStaging), [names[0]]);
    });

    it('[BSRO2] a bundle re-issued for the same core is a new join: acked, then it replaces the files in place', async () => {
      const { first, nodeCert } = await firstJoin();
      const { bundlePath } = writeBundle(tmp, undefined, { file: 'reissued.age' });
      const logs = [];
      const result = await consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: (m) => logs.push(m) });
      assert.equal(result.alreadyApplied, undefined);
      assert.equal(calls.length, 2, 'acked');
      assert.notEqual(fs.readFileSync(first.tlsPaths.certFile, 'utf8'), nodeCert);
      assert.match(logs.join('\n'), /carries another node certificate for core core-b than the one in place/);
      assert.ok(fs.readFileSync(first.configPath, 'utf8').includes(JSON.stringify(path.resolve(bundlePath))));
      // A refused ack leaves the earlier apply as it was.
      const third = writeBundle(tmp, undefined, { file: 'third.age' });
      const before = fs.readFileSync(first.configPath, 'utf8');
      await assert.rejects(consume({ bundlePath: third.bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: async () => ({ statusCode: 401, body: {} }), log: () => {} }), /HTTP 401/);
      assert.equal(fs.readFileSync(first.configPath, 'utf8'), before);
    });

    it('[BSRO3] a bundle of another core id is refused before the ack, the files in place untouched', async () => {
      const { first, configText, nodeCert } = await firstJoin();
      const { bundlePath } = writeBundle(tmp, undefined, { coreId: 'core-c', file: 'core-c.age' });
      await assert.rejects(consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
        (err) => /is a bundle for core core-c, and this host already holds the bundle applied for core core-b /.test(err.message) &&
          /Nothing done, the join token of core-c is unused/.test(err.message) &&
          /GET \/system\/admin\/cores .*GET \/nodes\?nonvoters/.test(err.message) &&
          err.message.includes('revoke-token core-b --ip') && !/already joined/.test(err.message));
      assert.equal(calls.length, 1, 'no ack');
      assert.equal(fs.existsSync(bundlePath), true);
      assert.equal(fs.readFileSync(first.configPath, 'utf8'), configText);
      assert.equal(fs.readFileSync(first.tlsPaths.certFile, 'utf8'), nodeCert);
    });

    it('[BSRO4] without a matching recorded hash the bundle is decrypted: no passphrase is refused with the way out, a wrong one too; the right one tells the same certificate; no ack', async () => {
      const { bundlePath, armored, first, configText } = await firstJoin();
      fs.writeFileSync(bundlePath, armored);
      // A file written before the hash was recorded (fingerprint kept).
      fs.writeFileSync(first.configPath, configText.replace(/^# Applied bundle file SHA-256: [^\n]*\n/m, ''));
      await assert.rejects(consume({ bundlePath, passphraseFile: path.join(tmp, 'deleted-pass.txt'), configDir, tlsDir, httpClient: ack, log: () => {} }),
        /passphrase file not found at .*telling whether it is the same one needs its passphrase\. If the earlier join is the one intended, start without --bootstrap/);
      await assert.rejects(consume({ bundlePath, passphrase: 'wrong-pass', configDir, tlsDir, httpClient: ack, log: () => {} }),
        /authentication failed/);
      assert.equal(calls.length, 1);
      assert.equal(fs.existsSync(bundlePath), true);
      const logs = [];
      const again = await consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: (m) => logs.push(m) });
      assert.equal(again.alreadyApplied, true);
      assert.match(logs.join('\n'), /\(core core-b, the same node certificate\)/);
      assert.equal(calls.length, 1);
      // The same with the hash of another file recorded: the decrypt comparison decides.
      fs.writeFileSync(bundlePath, armored);
      fs.writeFileSync(first.configPath, configText.replace(/^(# Applied bundle file SHA-256: )[^\n]*$/m, '$1' + '0'.repeat(64)));
      await assert.rejects(consume({ bundlePath, passphraseFile: path.join(tmp, 'deleted-pass.txt'), configDir, tlsDir, httpClient: ack, log: () => {} }),
        /needs its passphrase/);
      assert.equal(calls.length, 1);
    });
  });

  it('rejects when wrong passphrase is provided (does NOT POST ack, does NOT delete bundle)', async () => {
    const { bundlePath } = writeBundle(tmp);
    let posted = false;
    const fakeClient = async () => { posted = true; return { statusCode: 200, body: {} }; };

    await assert.rejects(
      consume({
        bundlePath,
        passphrase: 'wrong-pass',
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        httpClient: fakeClient,
        log: () => {}
      }),
      /authentication failed/
    );
    assert.equal(posted, false);
    assert.equal(fs.existsSync(bundlePath), true);
  });

  it('rejects empty passphrase file', async () => {
    const { bundlePath } = writeBundle(tmp);
    const passphraseFile = path.join(tmp, 'empty.txt');
    fs.writeFileSync(passphraseFile, '');
    await assert.rejects(
      consume({
        bundlePath,
        passphraseFile,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        log: () => {}
      }),
      /passphrase file is empty/
    );
  });

  it('[BPPF1] a join with a passphrase file names that file for deletion and leaves it in place', async () => {
    const { bundlePath } = writeBundle(tmp);
    const passphraseFile = path.join(tmp, 'pass.txt');
    fs.writeFileSync(passphraseFile, PASSPHRASE);
    const logs = [];
    await consume({
      bundlePath,
      passphraseFile,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls'),
      httpClient: async () => ({ statusCode: 200, body: { ok: true, cluster: { cores: [] } } }),
      log: (m) => logs.push(m)
    });
    assert.ok(logs.some((m) => m.includes(passphraseFile) && /delete it/.test(m)), logs.join('\n'));
    assert.equal(fs.existsSync(passphraseFile), true, 'the operator\'s file is not removed');
  });

  it('[BPPF2] a failed join with a passphrase file warns that the bundle and the passphrase are both on disk', async () => {
    const { bundlePath } = writeBundle(tmp);
    const passphraseFile = path.join(tmp, 'pass.txt');
    fs.writeFileSync(passphraseFile, PASSPHRASE);
    for (const httpClient of [
      async () => ({ statusCode: 401, body: { error: { id: 'token-invalid' } } }),
      async () => { throw new Error('connect ECONNREFUSED'); }
    ]) {
      const logs = [];
      await assert.rejects(consume({
        bundlePath,
        passphraseFile,
        configDir: path.join(tmp, 'config'),
        tlsDir: path.join(tmp, 'tls'),
        httpClient,
        log: (m) => logs.push(m)
      }));
      assert.ok(logs.some((m) => m.includes(bundlePath) && m.includes(passphraseFile) && /Delete both/.test(m)), logs.join('\n'));
      assert.equal(fs.existsSync(bundlePath), true);
      assert.equal(fs.existsSync(passphraseFile), true);
    }
  });
});

describe('[BSTG] consumer.consume writes nothing before an accepted ack', function () {
  this.timeout(20_000);
  let tmp, configDir, tlsDir;
  const OPERATOR_OVERRIDE = 'operator: kept\n';

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      this.skip();
    }
  });
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-consume-stage-'));
    configDir = path.join(tmp, 'config');
    tlsDir = path.join(tmp, 'tls');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, 'override-config.yml'), OPERATOR_OVERRIDE);
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function assertNothingWritten () {
    assert.deepEqual(fs.readdirSync(configDir), ['override-config.yml'], 'no staging directory left');
    assert.equal(fs.readFileSync(path.join(configDir, 'override-config.yml'), 'utf8'), OPERATOR_OVERRIDE);
    assert.equal(fs.existsSync(tlsDir), false, 'no TLS directory, no node key');
  }

  it('[BSTG1] a refused ack leaves no secret, key or override on disk and keeps the bundle', async () => {
    const { bundlePath } = writeBundle(tmp);
    const logs = [];
    await assert.rejects(consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir,
      tlsDir,
      httpClient: async () => ({ statusCode: 401, body: { error: { id: 'ack-refused' } } }),
      log: (m) => logs.push(m)
    }), /ack failed: HTTP 401/);
    assertNothingWritten();
    assert.equal(fs.existsSync(bundlePath), true);
    assert.ok(logs.some((l) => l.startsWith('Removed the staged files')));
  });

  it('[BSTG2] a network error or a clock refusal before the ack leaves nothing on disk either', async () => {
    const { bundlePath } = writeBundle(tmp);
    await assert.rejects(consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir,
      tlsDir,
      httpClient: async () => { throw new Error('connect ECONNREFUSED'); },
      log: () => {}
    }), /ECONNREFUSED/);
    assertNothingWritten();

    await assert.rejects(consumer.consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir,
      tlsDir,
      clockProbe: async () => ({ serverTimeMs: Date.now() + 120_000, rttMs: 1, localMs: Date.now() }),
      httpClient: async () => ({ statusCode: 200, body: {} }),
      log: () => {}
    }), /clock skew/);
    assertNothingWritten();
  });

  it('[BSTG3] the files reach their place only after the ack is accepted; the operator\'s override is untouched', async () => {
    const { bundlePath } = writeBundle(tmp);
    const overridePath = path.join(configDir, 'override-config.yml');
    const configPath = path.join(configDir, 'bootstrap-config.yml');
    let seenAtAck = null;
    const result = await consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir,
      tlsDir,
      httpClient: async () => {
        seenAtAck = {
          bootstrapConfig: fs.existsSync(configPath),
          tlsDir: fs.existsSync(tlsDir)
        };
        return { statusCode: 200, body: { ok: true, cluster: { cores: [] } } };
      },
      log: () => {}
    });
    assert.deepEqual(seenAtAck, { bootstrapConfig: false, tlsDir: false });

    assert.equal(result.configPath, configPath);
    assert.match(fs.readFileSync(configPath, 'utf8'), /adminAccessKey: admin-key-0123456789abcdef0123/);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(overridePath, 'utf8'), OPERATOR_OVERRIDE, 'the operator\'s file is never written');
    assert.ok(fs.readFileSync(result.tlsPaths.keyFile, 'utf8').includes('PRIVATE KEY'));
    assert.equal(fs.statSync(result.tlsPaths.keyFile).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(result.tlsPaths.caFile));
    assert.ok(fs.existsSync(result.tlsPaths.certFile));
    assert.deepEqual(fs.readdirSync(configDir).sort(), ['bootstrap-config.yml', 'override-config.yml'], 'staging directory removed');
    assert.equal(fs.existsSync(bundlePath), false);
  });

  it('[BSTG6] an override setting a key the bundle provides is refused (nothing written), accepted with force', async () => {
    const own = 'auth:\n  adminAccessKey: operator-own-key-0123456789\ncore:\n  id: my-core\nmail: kept\n';
    fs.writeFileSync(path.join(configDir, 'override-config.yml'), own);
    const { bundlePath } = writeBundle(tmp);
    const ack = async () => ({ statusCode: 200, body: { ok: true, cluster: { cores: [] } } });
    await assert.rejects(consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, log: () => {} }),
      (err) => /sets keys the bundle provides/.test(err.message) && err.message.includes('auth.adminAccessKey') && err.message.includes('core.id') && !err.message.includes('mail'));
    assert.deepEqual(fs.readdirSync(configDir), ['override-config.yml']);
    assert.equal(fs.existsSync(tlsDir), false);
    const result = await consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: ack, force: true, log: () => {} });
    assert.ok(fs.existsSync(result.configPath));
    assert.equal(fs.readFileSync(path.join(configDir, 'override-config.yml'), 'utf8'), own);
  });

  it('[BSTG5] an override written by an earlier --bootstrap is moved to a backup', async () => {
    const legacy = '# Generated by `bin/master.js --bootstrap` on 2026-01-01T00:00:00.000Z.\nauth:\n  adminAccessKey: old-key-0123456789abcdef\n';
    fs.writeFileSync(path.join(configDir, 'override-config.yml'), legacy, { mode: 0o600 });
    const { bundlePath } = writeBundle(tmp);
    const result = await consume({ bundlePath, passphrase: PASSPHRASE, configDir, tlsDir, httpClient: async () => ({ statusCode: 200, body: { ok: true, cluster: { cores: [] } } }), log: () => {} });
    assert.equal(fs.existsSync(path.join(configDir, 'override-config.yml')), false, 'no longer wins over the new file');
    assert.ok(result.previousGeneratedOverrideBackup != null);
    assert.equal(fs.readFileSync(result.previousGeneratedOverrideBackup, 'utf8'), legacy);
    assert.match(fs.readFileSync(result.configPath, 'utf8'), /adminAccessKey: admin-key-0123456789abcdef0123/);
  });

  it('[BSTG4] a staging directory left by an interrupted run is removed', async () => {
    const stale = path.join(configDir, '.bootstrap-staging-old');
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, 'node.key'), 'stale');
    const { bundlePath } = writeBundle(tmp);
    await assert.rejects(consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir,
      tlsDir,
      httpClient: async () => ({ statusCode: 401, body: {} }),
      log: () => {}
    }), /HTTP 401/);
    assertNothingWritten();
  });

  it('[BSTG7] a config directory that did not exist is not left behind', async () => {
    fs.rmSync(configDir, { recursive: true });
    const nested = path.join(tmp, 'new', 'config');
    const { bundlePath } = writeBundle(tmp);
    await assert.rejects(consume({
      bundlePath,
      passphrase: PASSPHRASE,
      configDir: nested,
      tlsDir,
      httpClient: async () => ({ statusCode: 401, body: {} }),
      log: () => {}
    }), /HTTP 401/);
    assert.equal(fs.existsSync(path.join(tmp, 'new')), false);
    assert.equal(fs.existsSync(tlsDir), false);
  });
});

describe('[CKBJ] consumer.consume clock-skew check', function () {
  this.timeout(20_000);
  let tmp;

  before(function () {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch {
      this.skip();
    }
  });
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-consume-skew-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function setup (probeResult, extra = {}) {
    const { bundlePath, caCertPem } = writeBundle(tmp);
    const acks = [];
    const probes = [];
    const logs = [];
    const opts = {
      bundlePath,
      passphrase: PASSPHRASE,
      configDir: path.join(tmp, 'config'),
      tlsDir: path.join(tmp, 'tls'),
      httpClient: async (url, body, ca) => {
        acks.push({ url, body, ca });
        return { statusCode: 200, body: { cluster: { cores: [] } } };
      },
      clockProbe: async (origin, ca) => {
        probes.push({ origin, ca });
        if (probeResult === 'none') return null;
        const localMs = Date.now();
        return { serverTimeMs: localMs + probeResult, rttMs: 12, localMs };
      },
      log: (m) => logs.push(m),
      ...extra
    };
    return { opts, acks, probes, logs, bundlePath, caCertPem };
  }

  it('[CKB1] refuses the join before the ack when the issuer clock is 120s ahead', async () => {
    const { opts, acks, logs, bundlePath } = setup(120_000);
    await assert.rejects(consumer.consume(opts), /clock skew of -120\.0s .* exceeds 30s; the join token was not used/);
    assert.equal(acks.length, 0, 'no ack sent');
    assert.equal(fs.existsSync(bundlePath), true, 'bundle kept for the re-run');
    assert.ok(logs.some((l) => l.includes('Fix this host\'s clock')));
  });

  it('[CKB2] refuses a local clock that is ahead too', async () => {
    const { opts, acks } = setup(-120_000);
    await assert.rejects(consumer.consume(opts), /clock skew of \+120\.0s/);
    assert.equal(acks.length, 0);
  });

  it('[CKB3] acks when the skew is within the threshold', async () => {
    const { opts, acks, logs } = setup(10_000);
    const result = await consumer.consume(opts);
    assert.equal(result.bundleDeleted, true);
    assert.equal(acks.length, 1);
    assert.ok(logs.some((l) => l.startsWith('clock check vs https://core-a.mc.example.com: skew=-10.0s')));
  });

  it('[CKB4] a custom threshold applies', async () => {
    const { opts, acks } = setup(10_000, { clockSkewSeconds: 5 });
    await assert.rejects(consumer.consume(opts), /exceeds 5s/);
    assert.equal(acks.length, 0);
  });

  it('[CKB5] clockSkewSeconds 0 disables the probe', async () => {
    const { opts, acks, probes } = setup(3_600_000, { clockSkewSeconds: 0 });
    await consumer.consume(opts);
    assert.equal(probes.length, 0);
    assert.equal(acks.length, 1);
  });

  it('[CKB6] continues with a warning when the answer carries no server time', async () => {
    const { opts, acks, logs } = setup('none');
    await consumer.consume(opts);
    assert.equal(acks.length, 1);
    assert.ok(logs.some((l) => l.startsWith('clock-skew check skipped: no server time')));
  });

  it('[CKB8] a probe transport error names the probe and sends no ack', async () => {
    const { opts, acks, bundlePath } = setup(0, {
      clockProbe: async () => { throw new Error('connect ECONNREFUSED'); }
    });
    await assert.rejects(consumer.consume(opts),
      /clock probe GET https:\/\/core-a\.mc\.example\.com\/ failed: connect ECONNREFUSED/);
    assert.equal(acks.length, 0);
    assert.equal(fs.existsSync(bundlePath), true);
  });

  it('[CKB7] probes the ack origin with the same CA trust as the ack', async () => {
    const pinned = setup(0);
    await consumer.consume(pinned.opts);
    assert.deepEqual(pinned.probes, [{ origin: 'https://core-a.mc.example.com/', ca: pinned.caCertPem }]);

    fs.rmSync(tmp, { recursive: true, force: true });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-consume-skew-'));
    const system = setup(0, { trustSystemCa: true });
    await consumer.consume(system.opts);
    assert.deepEqual(system.probes, [{ origin: 'https://core-a.mc.example.com/', ca: '' }]);
  });
});

describe('[CKPB] consumer.defaultClockProbe', function () {
  const http = require('node:http');
  let server, origin, handler;

  before((done) => {
    server = http.createServer((req, res) => handler(req, res));
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}/`;
      done();
    });
  });
  after((done) => { server.close(done); });

  it('[CKP1] reads meta.serverTime (seconds) and asks for JSON', async () => {
    let accept;
    handler = (req, res) => {
      accept = req.headers.accept;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ meta: { serverTime: 1700000000.5 } }));
    };
    const r = await consumer.defaultClockProbe(origin, '');
    assert.equal(accept, 'application/json');
    assert.equal(r.serverTimeMs, 1700000000500);
    assert.ok(r.rttMs >= 0);
    assert.ok(Math.abs(r.localMs - Date.now()) < 60_000);
  });

  it('[CKP2] falls back to the Date header', async () => {
    handler = (req, res) => {
      res.setHeader('content-type', 'text/html');
      res.setHeader('date', 'Tue, 14 Nov 2023 22:13:20 GMT');
      res.end('<html></html>');
    };
    const r = await consumer.defaultClockProbe(origin, '');
    assert.equal(r.serverTimeMs, Date.parse('Tue, 14 Nov 2023 22:13:20 GMT'));
  });

  it('[CKP3] resolves null when there is no server time at all', async () => {
    handler = (req, res) => {
      res.sendDate = false;
      res.end('{}');
    };
    assert.equal(await consumer.defaultClockProbe(origin, ''), null);
  });

  it('[CKP4] rejects on a transport error', async () => {
    await assert.rejects(consumer.defaultClockProbe('http://127.0.0.1:1/', ''));
  });
});
