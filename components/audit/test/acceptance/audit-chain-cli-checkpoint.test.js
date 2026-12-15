/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, assert, cuid */

/**
 * [ACCK] `bin/audit-chain.js keygen` and `checkpoint`: a key written once
 * (mode 600, never replaced) with its public key printed; the heads of the
 * trails signed with the configured key and anchored, idle trails left as
 * they are.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const { checkpointSignatureValid, auditChainKeyId, parseAnchorLine } = require('storages/interfaces/auditStorage/auditChain.ts');

const CLI = path.resolve(__dirname, '../../../../bin/audit-chain.js');
const REPO_ROOT = path.resolve(__dirname, '../../../../');

describe('[ACCK] bin/audit-chain.js keygen and checkpoint', function () {
  this.timeout(120_000);
  let auditStorage, tmpDir;

  function auditRow (id, time) {
    return {
      id,
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-cli-test', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', n: id }
    };
  }

  /**
   * Runs the command as a core's shell would, on this process's stores (its
   * configuration and engines); `checkpoint` settings through the environment.
   */
  function runCli (args, checkpoint = {}) {
    const env = { ...process.env, ...childStorageEngineEnv() };
    for (const [k, v] of Object.entries(checkpoint)) env['audit__chain__checkpoint__' + k] = v;
    const res = spawnSync('node', [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 90_000, env });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  }

  before(async function () {
    await initTests();
    await initCore();
    auditStorage = require('storages').auditStorage;
    if (auditStorage == null || typeof auditStorage.useAuditChain !== 'function') return this.skip();
    auditStorage.useAuditChain(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acck-'));
  });

  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('[ACCK1] keygen writes the private key once, mode 600, and prints its public key and key id', () => {
    const out = path.join(tmpDir, 'key-' + cuid() + '.pem');
    let res = runCli(['keygen', '--out', out]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600);
    const privateKey = crypto.createPrivateKey(fs.readFileSync(out));
    assert.strictEqual(privateKey.asymmetricKeyType, 'ed25519');
    const publicKey = crypto.createPublicKey(res.stdout);
    assert.deepStrictEqual(publicKey.export({ type: 'spki', format: 'der' }), crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }));
    assert.match(res.stderr, new RegExp('key id ' + auditChainKeyId(publicKey).replace(':', '\\:')));
    assert.doesNotMatch(res.stdout + res.stderr, /PRIVATE KEY/, 'the private key is never printed');
    const before = fs.readFileSync(out);
    res = runCli(['keygen', '--out', out]);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /exists: refused/);
    assert.deepStrictEqual(fs.readFileSync(out), before, 'never replaced');
    res = runCli(['keygen']);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /--out <file> is required/);
  });

  it('[ACCK2] checkpoint signs the head of a trail with records chained since its last checkpoint, anchors it, and leaves an idle trail', async () => {
    const keyFile = path.join(tmpDir, 'key-' + cuid() + '.pem');
    assert.strictEqual(runCli(['keygen', '--out', keyFile]).status, 0);
    const publicKey = crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(keyFile)));
    const anchorFile = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const settings = { privateKeyFile: keyFile, anchorFile };
    const userId = 'acck-' + cuid();
    const db = await auditStorage.forUser(userId);
    const t0 = Math.floor(Date.now() / 1000) - 60;
    for (let i = 0; i < 3; i++) await db.createEvent(auditRow(cuid(), t0 + i));

    let res = runCli(['checkpoint', '--user', userId], settings);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp(`trail ${userId}: signed at seq 3`));
    let cps = await db.auditCheckpoints();
    assert.deepStrictEqual(cps.map((c) => [c.seq, c.reason, c.keyId]), [[3, 'manual', auditChainKeyId(publicKey)]]);
    assert.ok(checkpointSignatureValid(userId, cps[0], publicKey));
    const lines = fs.readFileSync(anchorFile, 'utf8').trim().split('\n').map(parseAnchorLine);
    assert.deepStrictEqual(lines.map((l) => [l.userId, l.seq, l.reason, l.signature]), [[userId, 3, 'manual', cps[0].signature]]);

    res = runCli(['checkpoint', '--user', userId], settings);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp(`trail ${userId}: up to date \\(checkpoint at seq 3\\)`));
    assert.strictEqual((await db.auditCheckpoints()).length, 1, 'an idle trail is left as it is');

    await db.createEvent(auditRow(cuid(), t0 + 10));
    res = runCli(['checkpoint', '--user', userId], settings);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    cps = await db.auditCheckpoints();
    assert.deepStrictEqual(cps.map((c) => [c.seq, c.reason]), [[3, 'manual'], [4, 'manual']]);
    assert.strictEqual(fs.readFileSync(anchorFile, 'utf8').trim().split('\n').length, 2);

    // verify --pubkey --anchors on what checkpoint wrote.
    const pubFile = path.join(tmpDir, 'pub-' + cuid() + '.pem');
    fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }));
    res = runCli(['verify', '--user', userId, '--pubkey', pubFile, '--anchors', anchorFile, '--json']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.deepStrictEqual(report.publicKeys, [auditChainKeyId(publicKey)]);
    assert.deepStrictEqual([report.trails[0].checkpoints, report.trails[0].anchors], [{ stored: 2, signatureVerified: 2, belowCut: 0 }, { checked: 2, belowCut: 0 }]);
    // An anchor line that is not in the store: exit 1.
    const written = fs.readFileSync(anchorFile, 'utf8').trim().split('\n');
    const extra = path.join(tmpDir, 'anchors-extra-' + cuid() + '.jsonl');
    fs.writeFileSync(extra, written.join('\n') + '\n' + JSON.stringify({ ...JSON.parse(written[1]), reason: 'periodic' }) + '\n');
    res = runCli(['verify', '--user', userId, '--pubkey', pubFile, '--anchors', extra]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /FAIL anchor-mismatch at seq 4: anchored checkpoint \(periodic\) at seq 4: the checkpoint is not stored in the trail; its signature does not verify/);
    // Files that are not what they should be: could not run.
    fs.writeFileSync(extra, '{"v":1}\n');
    res = runCli(['verify', '--anchors', extra]);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /line 1 of .* is not an audit chain anchor line/);
    res = runCli(['verify', '--pubkey', anchorFile]);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /--pubkey: .* is not an Ed25519 public key/);
  });

  it('[ACCK4] verify --anchors reads the file line by line: with --user, the lines of other trails never reach the verdict; a directory or a truncated last line cannot run', async () => {
    const keyFile = path.join(tmpDir, 'key-' + cuid() + '.pem');
    assert.strictEqual(runCli(['keygen', '--out', keyFile]).status, 0);
    const publicKey = crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(keyFile)));
    const pubFile = path.join(tmpDir, 'pub-' + cuid() + '.pem');
    fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }));
    const anchorFile = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const userId = 'acck-' + cuid();
    const db = await auditStorage.forUser(userId);
    const t0 = Math.floor(Date.now() / 1000) - 60;
    for (let i = 0; i < 3; i++) await db.createEvent(auditRow(cuid(), t0 + i));
    assert.strictEqual(runCli(['checkpoint', '--user', userId], { privateKeyFile: keyFile, anchorFile }).status, 0);
    const own = fs.readFileSync(anchorFile, 'utf8').trim().split('\n');
    // Lines of two other trails, interleaved: one of a trail of this store whose checkpoint is not stored, one of a trail gone.
    const other = 'acck-' + cuid();
    await (await auditStorage.forUser(other)).createEvent(auditRow(cuid(), t0));
    const foreign = (u) => JSON.stringify({ ...JSON.parse(own[0]), userId: u });
    const mixed = path.join(tmpDir, 'anchors-mixed-' + cuid() + '.jsonl');
    fs.writeFileSync(mixed, [foreign(other), own[0], '', foreign('gone-' + cuid())].join('\n') + '\n');
    let res = runCli(['verify', '--user', userId, '--pubkey', pubFile, '--anchors', mixed, '--json']);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    let report = JSON.parse(res.stdout);
    assert.deepStrictEqual(report.trails.map((t) => [t.userId, t.status, t.anchors]), [[userId, 'pass', { checked: 1, belowCut: 0 }]]);
    assert.deepStrictEqual(report.anchoredTrailsAbsent, []);
    // The other trail asked for: its line fails it.
    res = runCli(['verify', '--user', other, '--anchors', mixed, '--json']);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    report = JSON.parse(res.stdout);
    assert.ok(report.trails[0].findings.some((f) => f.class === 'anchor-mismatch'), JSON.stringify(report.trails[0].findings));
    // A directory, a truncated last line: could not run.
    res = runCli(['verify', '--user', userId, '--anchors', tmpDir]);
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /--anchors: .* cannot be read/);
    fs.writeFileSync(mixed, own[0] + '\n' + own[0].slice(0, 40));
    res = runCli(['verify', '--user', userId, '--anchors', mixed]);
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /--anchors: line 2 of .* is not an audit chain anchor line/);
  });

  it('[ACCK3] checkpoint without a key, with a key that is not the configured key id, or for an unknown trail: exit 2, nothing signed', async () => {
    const userId = 'acck-' + cuid();
    const db = await auditStorage.forUser(userId);
    await db.createEvent(auditRow(cuid(), Math.floor(Date.now() / 1000)));
    let res = runCli(['checkpoint', '--user', userId]);
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /no checkpoint key is configured/);
    const keyFile = path.join(tmpDir, 'key-' + cuid() + '.pem');
    assert.strictEqual(runCli(['keygen', '--out', keyFile]).status, 0);
    res = runCli(['checkpoint', '--user', userId], { privateKeyFile: keyFile, keyId: 'sha256:' + '0'.repeat(64) });
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /keyId/);
    res = runCli(['checkpoint', '--user', 'no-such-trail-' + cuid()], { privateKeyFile: keyFile });
    assert.strictEqual(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /no audit trail in this store for/);
    assert.deepStrictEqual(await db.auditCheckpoints(), []);
    res = runCli(['checkpoint', '--json']);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /--json is not an option of checkpoint/);
  });
});
