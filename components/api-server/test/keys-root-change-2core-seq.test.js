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
/* global initTests, initCore, getNewFixture, assert, cuid */

/**
 * A declared change of the key root, started for real: each core is a
 * `bin/master.js` process (its key-root and token checks, then one API worker
 * serving HTTP), on this engine. Two cores share the platform store of the
 * suite; core A holds the suite's user data, core B its own. Also: a master
 * started on a root the platform never had, and an account backup taken
 * before a change and restored after it with `bin/backup.js`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { getConfigSync } = require('@pryv/boiler');
const { childTestEnv } = require('test-helpers');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW, keyRootProgressRowKey, parseProgressRow } = require('business/src/keys/keyRootGuard.ts');
const { keyRootCheck, deriveFromRoot, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');
const { resolveTotpKey, TOTP_KEY_PURPOSE } = require('business/src/mfa/totpKeys.ts');
const { IDENTITY_KEY_PURPOSE, resolveIdentityKey } = require('business/src/autoDeletion/state.ts');
const { encryptJson, decryptJson } = require('business/src/acme/AtRestEncryption.ts');
const { ledgerKey, writeErasureRecord, readErasureRecord, LEDGER_PREFIX, userIdHash } = require('business/src/erasureLedger/index.ts');
const pc = require('business/src/platformConfig/index.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const MASTER = path.join(REPO_ROOT, 'bin/master.js');
const NEW_ROOT = 'krca5-the-new-key-root-' + 'n3W'.repeat(10);
const STRAY_ROOT = 'krca9-a-root-this-platform-never-had-' + 's7r'.repeat(6);
const SMS_KEY = 'services.mfa.methods.sms.endpoints';
const CANARY = 'krca5-canary-' + 'c4n'.repeat(6);
const CORE_A = 'krca5-a';
const CORE_B = 'krca5-b';
const B_DATA = 'krca5-b';

/** A port no process listens on now. */
function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function usesPostgres () {
  const config = getConfigSync();
  return ['base', 'series', 'file', 'audit'].some((kind) => config.get('storages:' + kind + ':engine') === 'postgresql');
}

/** Core B's own user data: dropped, and with `create` created empty (a master creates its schema). */
async function resetCoreBData (create) {
  fs.rmSync(path.join(REPO_ROOT, 'var-pryv/users-' + B_DATA), { recursive: true, force: true });
  if (!usesPostgres()) return;
  const { Client } = require('pg');
  const pg = getConfigSync().get('storages:engines:postgresql');
  const client = new Client({ host: pg.host, port: pg.port, user: pg.user, password: pg.password || undefined, database: 'postgres' });
  await client.connect();
  try {
    for (let tries = 1; ; tries++) {
      try {
        await client.query(`DROP DATABASE IF EXISTS "pryv-node-test-${B_DATA}" WITH (FORCE)`);
        break;
      } catch (err) {
        if (err.code !== '42501' || tries >= 10) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (create) await client.query(`CREATE DATABASE "pryv-node-test-${B_DATA}"`);
  } finally {
    await client.end();
  }
}

describe('[KRCA5] a declared change of the key root on two cores started by bin/master.js', function () {
  this.timeout(0);

  let platformDB, config, adminKey, suiteCoreId, row, tmp, pins, outputs, rqliteUrl, fixtures, setupCodeBefore;
  const cores = {};
  const running = new Set();

  const forgetRecorded = () => forgetRecordedKeyRootsForTests();
  beforeEach(forgetRecorded);

  // The configurations: S0 the root in effect (the suite's admin key, set as auth.keyRoot), S1 the new root with the
  // previous one and the pins, S2 the new root and the pins, S1' the way back (used to put the suite back).
  const S0 = () => ({ auth__keyRoot: adminKey });
  const S1 = () => ({ auth__keyRoot: NEW_ROOT, auth__keyRootPrevious: adminKey, ...pins });
  const S2 = () => ({ auth__keyRoot: NEW_ROOT, ...pins });
  const S1back = () => ({ auth__keyRoot: adminKey, auth__keyRootPrevious: NEW_ROOT, ...pins });
  const reader = (values) => ({ get: (p) => values[p], getLocal: (p) => values[p] });

  /** The cores a former test registered (core-info rows), not this test's two: ignored by `begin`, forced past by `finish`. */
  async function othersThan (selfId) {
    const ids = new Set((await platformDB.getAllCoreInfos()).map((c) => c?.id).filter((id) => typeof id === 'string'));
    for (const id of [selfId, CORE_A, CORE_B]) ids.delete(id);
    return [...ids];
  }
  const ignoring = (ids, force) => ids.length === 0 ? [] : [...(force ? ['--force'] : []), ...ids.flatMap((id) => ['--ignore-core', id])];

  function runCli (file, args, env = {}) {
    const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', file), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...childTestEnv(), core__id: suiteCoreId, ...env },
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 1e8
    });
    const out = { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    outputs.push(out.stdout + '\n' + out.stderr);
    return out;
  }

  /** The environment of a core's commands: its id and its own user data. */
  const coreEnv = (core, roots) => ({ core__id: core.id, ...core.dataEnv, ...roots });

  /**
   * Starts `bin/master.js` for `core` under `roots`. Resolves `{ ready: true }`
   * once its API worker answers HTTP, or `{ ready: false, status, output }`
   * when the master exits first (a refused start).
   */
  async function startMaster (core, roots) {
    if (core.cacheFile != null) fs.rmSync(core.cacheFile, { force: true });
    // The suite's databases and platform store (childTestEnv), then this core's own: its id, its user data, its
    // ports (set after, so they win over the forwarded broker port).
    const env = {
      ...process.env,
      ...childTestEnv(),
      ...coreEnv(core, roots),
      platform__configStore__cacheFile: core.cacheFile,
      storages__engines__rqlite__external: 'true',
      storages__engines__rqlite__url: rqliteUrl,
      http__port: String(core.port),
      http__previewsPort: String(core.previewsPort),
      tcpBroker__port: String(core.brokerPort),
      cluster__apiWorkers: '1',
      cluster__hfsWorkers: '0',
      cluster__previewsWorker: 'false',
      logs__console__active: 'true',
      logs__console__level: 'info'
    };
    const child = spawn('node', [MASTER], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => { running.delete(child); resolve({ code, signal }); }));
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const done = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 500))]);
      if (done != null) {
        outputs.push(output);
        return { ready: false, status: done.code, output };
      }
      if (/Master process ready/.test(output)) {
        try {
          await fetch('http://127.0.0.1:' + core.port + '/');
          core.child = child;
          core.exited = exited;
          core.output = () => output;
          return { ready: true, output };
        } catch { /* the worker is not listening yet */ }
      }
    }
    await stopChild(child, exited);
    throw new Error('the master of ' + core.id + ' was neither ready nor stopped within 180 s:\n' + output);
  }

  async function stopChild (child, exited) {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill('SIGTERM');
    const done = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 30000))]);
    if (done == null) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  async function stopMaster (core) {
    if (core.child == null) return;
    await stopChild(core.child, core.exited);
    outputs.push(core.output());
    core.child = null;
  }

  async function assertStarts (core, roots, what) {
    const res = await startMaster(core, roots);
    assert.ok(res.ready, what + ': the master did not start (exit ' + res.status + '):\n' + res.output);
    return res;
  }

  async function assertRefused (core, roots, what, pattern) {
    const res = await startMaster(core, roots);
    if (res.ready) {
      await stopMaster(core);
      assert.fail(what + ': the master started');
    }
    assert.equal(res.status, 1, what + ':\n' + res.output);
    assert.match(res.output, pattern, what);
    return res;
  }

  /** The progress row of a core: its check value and the previous one. */
  async function progress (core) {
    const parsed = parseProgressRow(await platformDB.getPlatformKv(keyRootProgressRowKey(core.id)));
    return parsed == null ? null : [parsed.check, parsed.previous];
  }

  /** Whether the platform secret row applied on the core's last start (the boot cache lists what it applied). */
  function appliedSecret (core) {
    const content = JSON.parse(fs.readFileSync(core.cacheFile, 'utf8'));
    return Object.prototype.hasOwnProperty.call(content.platform ?? {}, SMS_KEY);
  }

  /** A token authenticated by the API worker of a running core: the status, and the error id when refused. */
  async function accessInfo (core, username, token) {
    const res = await fetch('http://127.0.0.1:' + core.port + '/' + username + '/access-info', { headers: { authorization: token } });
    const body = await res.json().catch(() => null);
    return res.status === 200 ? 200 : res.status + ' ' + JSON.stringify(body?.error ?? body);
  }

  async function assertServed (core, username, token, what) {
    const got = await accessInfo(core, username, token);
    assert.equal(got, 200, what + ': ' + got);
  }

  /** `change-root status --json`: the side each core reports. */
  function sides (env) {
    const status = runCli('keys.js', ['change-root', 'status', '--json'], env);
    assert.equal(status.status, 0, status.stdout + status.stderr);
    const block = JSON.parse(status.stdout);
    const sideOf = (id) => block.cores.find((c) => c.id === id)?.runsUnder ?? 'not-listed';
    return { block, a: sideOf(CORE_A), b: sideOf(CORE_B) };
  }

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    config = getConfigSync();
    adminKey = config.get('auth:adminAccessKey');
    suiteCoreId = require('platform').platform.coreId;
    rqliteUrl = config.get('storages:engines:rqlite:url');
    outputs = [];
    fixtures = getNewFixture();
    await keyRootAtBoot({ kv: platformDB, config, coreId: suiteCoreId, log: () => {}, warn: () => {} });
    row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krca5-'));
    setupCodeBefore = fs.existsSync(path.join(REPO_ROOT, 'config/setup-code.txt'));
    await resetCoreBData(true);
    cores.a = { id: CORE_A, dataEnv: {}, cacheFile: path.join(tmp, 'cache-a.json') };
    cores.b = {
      id: CORE_B,
      dataEnv: {
        storages__engines__postgresql__database: 'pryv-node-test-' + B_DATA,
        storages__engines__sqlite__path: path.join(REPO_ROOT, 'var-pryv/users-' + B_DATA)
      },
      cacheFile: path.join(tmp, 'cache-b.json')
    };
    for (const core of [cores.a, cores.b]) {
      core.port = await freePort();
      core.previewsPort = await freePort();
      core.brokerPort = await freePort();
    }
    const pinFile = path.join(tmp, 'pins.yml');
    const pinned = runCli('keys.js', ['pin', '--out', pinFile], S0());
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    const fragment = yaml.load(fs.readFileSync(pinFile, 'utf8'));
    pins = {
      services__mfa__methods__totp__secretsKey: fragment.services.mfa.methods.totp.secretsKey,
      account__autoDeletion__transfer__identitySecretsKey: fragment.account.autoDeletion.transfer.identitySecretsKey,
      accountErasure__ledger__hmacKey: fragment.accountErasure.ledger.hmacKey
    };
  });

  /** The row, the suite's tokens and the platform rows back as the suite left them. */
  async function restore () {
    for (const core of [cores.a, cores.b]) if (core != null) await stopMaster(core);
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
    const back = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], S1back());
    assert.ok([0, 2].includes(back.status), back.stdout + back.stderr);
    await keyRootAtBoot({ kv: platformDB, config, coreId: suiteCoreId, log: () => {}, warn: () => {} });
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX]) {
      for (const { key } of await platformDB.listPlatformKvEntries(prefix)) await platformDB.deletePlatformKv(key);
    }
    await platformDB.deleteObservabilityValue('otlp-headers');
    for (const id of [CORE_A, CORE_B]) {
      await platformDB.deletePlatformKv(keyRootProgressRowKey(id));
      await platformDB.deleteCoreInfo(id);
    }
    await pc.loadScope(config, platformDB, suiteCoreId);
    forgetRecorded();
  }

  after(async () => {
    for (const child of [...running]) child.kill('SIGKILL');
    if (platformDB != null) await restore();
    await fixtures?.clean();
    await resetCoreBData(false);
    if (!setupCodeBefore) fs.rmSync(path.join(REPO_ROOT, 'config/setup-code.txt'), { force: true });
    if (tmp != null) fs.rmSync(tmp, { recursive: true, force: true });
    // No output holds a root, a pinned key or the canary.
    const secrets = [adminKey, NEW_ROOT, STRAY_ROOT, ...Object.values(pins ?? {}), CANARY];
    for (const out of outputs ?? []) for (const s of secrets) assert.ok(!out.includes(s), 'an output holds a secret');
  });

  it('[KRCA9] bin/master.js on a root the platform never had, or under a new root before the change is declared: refused before it forks, exit 1, the reason and the way out', async () => {
    const before = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const stray = await assertRefused(cores.a, { auth__keyRoot: STRAY_ROOT }, 'a stray root',
      /key root: the key root of this core is not the one this platform's data was written under/);
    assert.match(stray.output, /Refusing to start: stored tokens, TOTP secrets, the erasure ledger and other keys derived from it would not match/);
    assert.doesNotMatch(stray.output, /Forking \d+ API worker/, 'no worker forked');
    // the admin key changed, no auth.keyRoot: the key-root check says to set it to the former admin key (or, where
    // auth.keyRoot is mandatory, the configuration check refuses the missing setting first)
    const rotated = await assertRefused(cores.a, { auth__keyRoot: '', auth__adminAccessKey: STRAY_ROOT }, 'the admin key changed without auth.keyRoot',
      /set auth\.keyRoot to the previous value of auth\.adminAccessKey|auth\.keyRoot is not set: since 2\.0\.0-rc\.\d+ a core without it does not start/);
    assert.doesNotMatch(rotated.output, /Forking \d+ API worker/);
    // the new root with the previous one, before begin: names the command to declare the change
    await assertRefused(cores.a, S1(), 'S1 before begin', /no change of the key root is declared: run `node bin\/keys\.js change-root begin`/);
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), before, 'a refused start never writes the row');
    assert.equal(await progress(cores.a), null, 'nor its progress row');
    // the root in effect: starts, writes its progress row
    await assertStarts(cores.a, S0(), 'S0');
    await stopMaster(cores.a);
    assert.deepEqual(await progress(cores.a), [keyRootCheck(adminKey), null]);
  });

  it('[KRCA5] two cores through the change, one at a time: each start refused or accepted as the row says, the progress rows and change-root status follow, tokens, the platform secret, TOTP, identity and ledger read under the new root', async () => {
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck(NEW_ROOT);
    const smsValue = { single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer ' + CANARY } } };
    const r1 = reader({ 'auth:keyRoot': adminKey });
    const s2 = reader({
      'auth:keyRoot': NEW_ROOT,
      'services:mfa:methods:totp:secretsKey': pins.services__mfa__methods__totp__secretsKey,
      'account:autoDeletion:transfer:identitySecretsKey': pins.account__autoDeletion__transfer__identitySecretsKey,
      'accountErasure:ledger:hmacKey': pins.accountErasure__ledger__hmacKey
    });
    const erasedId = 'krca5-' + cuid();
    try {
      // Data under the root in effect: an account on core A with a token, a platform secret row, a TOTP secret
      // sealed as an enrolment made before the pins seals it, a transfer identity envelope, a ledger row.
      const username = 'krca5' + cuid().slice(-12).toLowerCase();
      const user = await fixtures.user(username);
      const token = cuid();
      await user.access({ type: 'personal', token });
      await user.session(token);
      await pc.setEntry(platformDB, SMS_KEY, smsValue, { kind: 'cli', coreId: suiteCoreId },
        { seal: pc.writeSealer('platform', suiteCoreId, reader({ 'auth:keyRoot': adminKey, 'core:id': suiteCoreId })) });
      const totpEnvelope = encryptJson({ secret: 'JBSWY3DPEHPK3PXP' }, deriveFromRoot(adminKey, TOTP_KEY_PURPOSE), 'krca5-totp');
      const identityEnvelope = encryptJson({ name: 'Bea' }, deriveFromRoot(adminKey, IDENTITY_KEY_PURPOSE), 'krca5-identity');
      await writeErasureRecord(platformDB, ledgerKey(r1), {
        userId: erasedId, username: erasedId, startedAt: 1, deletedAt: 2, trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null
      });

      // S0 on both cores: both start, report the root in effect, apply the secret; core A serves the token.
      await assertStarts(cores.a, S0(), 'A under S0');
      await assertServed(cores.a, username, token, 'core A serves the token under the previous root');
      assert.ok(appliedSecret(cores.a));
      await stopMaster(cores.a);
      await assertStarts(cores.b, S0(), 'B under S0');
      assert.ok(appliedSecret(cores.b));
      await stopMaster(cores.b);
      assert.deepEqual(await progress(cores.a), [c1, null]);
      assert.deepEqual(await progress(cores.b), [c1, null]);

      // begin, from an S1 configuration on core A's host: the cores keep running under the previous root.
      const begun = runCli('keys.js', ['change-root', 'begin', ...ignoring(await othersThan(CORE_A), false)], coreEnv(cores.a, S1()));
      assert.equal(begun.status, 0, begun.stdout + begun.stderr);
      assert.deepEqual(JSON.parse(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW)).checks, [c1, c2]);
      let now = sides(coreEnv(cores.a, S1()));
      assert.deepEqual([now.a, now.b], ['from', 'from']);
      await assertStarts(cores.b, S0(), 'B under S0 once the change is declared');
      assert.match(cores.b.output(), /a change of the key root is declared/i);
      await stopMaster(cores.b);

      // Core A switched to S1: refused while its tokens are under the previous root, then re-keyed (core stopped).
      await assertRefused(cores.a, S1(), 'A under S1 before its token re-key', /node bin\/access-tokens\.js rekey --from-key-root-previous/);
      const rekeyed = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], coreEnv(cores.a, S1()));
      assert.ok([0, 2].includes(rekeyed.status), rekeyed.stdout + rekeyed.stderr);
      assert.match(rekeyed.stdout, /Re-keyed [1-9]\d* access row\(s\)/);
      await assertStarts(cores.a, S1(), 'A under S1');
      await assertServed(cores.a, username, token, 'core A serves the token under the new root');
      assert.ok(appliedSecret(cores.a), 'core A opens the secret row under the previous root');
      await stopMaster(cores.a);
      assert.deepEqual(await progress(cores.a), [c2, c1]);
      now = sides(coreEnv(cores.a, S1()));
      assert.deepEqual([now.a, now.b], ['to', 'from']);
      assert.equal(now.block.platformRowsUnderPrevious, 1);

      // Core B, still S0, keeps starting and applying the secret; finish is refused while it reports the previous root.
      await assertStarts(cores.b, S0(), 'B under S0 while A runs under S1');
      assert.ok(appliedSecret(cores.b));
      await stopMaster(cores.b);
      const early = runCli('keys.js', ['change-root', 'finish', ...ignoring(await othersThan(CORE_A), true)], coreEnv(cores.a, S1()));
      assert.equal(early.status, 2, early.stdout + early.stderr);
      assert.ok(early.stderr.includes(CORE_B), early.stderr);

      // Core B switched to S1 (its own store holds no token: its re-key finds nothing).
      const rekeyedB = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], coreEnv(cores.b, S1()));
      assert.ok([0, 2].includes(rekeyedB.status), rekeyedB.stdout + rekeyedB.stderr);
      await assertStarts(cores.b, S1(), 'B under S1');
      assert.ok(appliedSecret(cores.b));
      await stopMaster(cores.b);
      now = sides(coreEnv(cores.a, S1()));
      assert.deepEqual([now.a, now.b], ['to', 'to']);

      // The platform rows sealed again, then finish.
      const sealed = runCli('platform-config.js', ['secrets', 'rekey', '--from-key-root-previous', ...((await othersThan(CORE_A)).length > 0 ? ['--force'] : [])], coreEnv(cores.a, S1()));
      assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
      const finished = runCli('keys.js', ['change-root', 'finish', ...ignoring(await othersThan(CORE_A), true)], coreEnv(cores.a, S1()));
      assert.equal(finished.status, 0, finished.stdout + finished.stderr);
      const after = JSON.parse(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW));
      assert.deepEqual([after.checks, after.changed.from, after.change], [[c2], c1, undefined]);

      // S2 on both: they start, read the token and the secret; without the pins, refused; a core left on the
      // previous root is refused with the way out.
      await assertStarts(cores.a, S2(), 'A under S2');
      await assertServed(cores.a, username, token, 'core A serves the token after the change');
      assert.ok(appliedSecret(cores.a), 'the secret row sealed again opens under the new root alone');
      await stopMaster(cores.a);
      await assertStarts(cores.b, S2(), 'B under S2');
      assert.ok(appliedSecret(cores.b));
      await stopMaster(cores.b);
      assert.deepEqual(await progress(cores.a), [c2, null]);
      assert.deepEqual(await progress(cores.b), [c2, null]);
      await assertRefused(cores.b, { auth__keyRoot: NEW_ROOT }, 'B under S2 without the pins', /Refusing to start: TOTP codes, transfer identities and erasure-ledger matches would fail/);
      await assertRefused(cores.b, S0(), 'B left on the previous root', /This platform changed its key root/);

      // What the pins keep: the TOTP secret, the identity and the ledger row written before, read with S2's keys.
      assert.deepEqual(decryptJson(totpEnvelope, await resolveTotpKey({ secretsKey: pins.services__mfa__methods__totp__secretsKey }), 'krca5-totp'), { secret: 'JBSWY3DPEHPK3PXP' });
      assert.deepEqual(decryptJson(identityEnvelope, resolveIdentityKey(pins.account__autoDeletion__transfer__identitySecretsKey, NEW_ROOT), 'krca5-identity'), { name: 'Bea' });
      assert.throws(() => decryptJson(identityEnvelope, resolveIdentityKey(null, NEW_ROOT), 'krca5-identity'), 'without the pin the new root does not open it');
      assert.ok(await readErasureRecord(platformDB, ledgerKey(s2), erasedId) != null, 'the ledger row is found under the pinned key');
      // the suite's own tokens are under the new root now (re-keyed back in restore)
      const tokens = runCli('access-tokens.js', ['status'], coreEnv(cores.a, S2()));
      assert.equal(tokens.status, 0, tokens.stdout + tokens.stderr);
      assert.equal(yaml.load(tokens.stdout).kid, createTokenProtection(NEW_ROOT).kid);
    } finally {
      await platformDB.deletePlatformKv(LEDGER_PREFIX + userIdHash(ledgerKey(r1), erasedId));
      await restore();
    }
  });

  it('[KRBK] an account backed up before a change of the key root, restored after it with bin/backup.js: its token sealed under the new root and served, the erasure ledger read under the pinned key', async () => {
    const r1 = reader({ 'auth:keyRoot': adminKey });
    const username = 'krbk' + cuid().slice(-12).toLowerCase();
    let userId;
    try {
      const user = await fixtures.user(username);
      userId = user.attrs.id;
      const token = cuid();
      // an app access: valid without a session, so the restored token is served as it was (sessions are not backed up)
      await user.access({ type: 'app', token, name: 'krbk-app', permissions: [{ streamId: '*', level: 'read' }] });
      await user.stream({ id: 'krbk-' + cuid().slice(-10), name: 'KRBK' });
      await assertStarts(cores.a, S0(), 'a core under S0 before the backup');
      await assertServed(cores.a, username, token, 'the token is served before the backup');
      await stopMaster(cores.a);
      // The change below runs on one core, this one: core A's rows (written by that start) are not part of it.
      await platformDB.deletePlatformKv(keyRootProgressRowKey(CORE_A));
      await platformDB.deleteCoreInfo(CORE_A);
      const dir = path.join(tmp, 'backup-' + username);
      const backedUp = runCli('backup.js', ['--output', dir, '--user', username], S0());
      assert.equal(backedUp.status, 0, backedUp.stdout + backedUp.stderr);
      // an erasure of the account recorded after the backup, under the previous root's ledger key
      await writeErasureRecord(platformDB, ledgerKey(r1), {
        userId, username, startedAt: Date.now() - 1000, deletedAt: Date.now(), trigger: 'holder', coreId: null, stepsCompleted: [], auditMode: 'erase', attempts: 1, serverVersion: null
      });

      // The whole change on the suite's store (one core: this one).
      const others = await othersThan(suiteCoreId);
      const begun = runCli('keys.js', ['change-root', 'begin', ...ignoring(others, false)], S1());
      assert.equal(begun.status, 0, begun.stdout + begun.stderr);
      const rekeyed = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], S1());
      assert.ok([0, 2].includes(rekeyed.status), rekeyed.stdout + rekeyed.stderr);
      await keyRootAtBoot({
        kv: platformDB,
        config: reader({
          'auth:keyRoot': NEW_ROOT,
          'auth:keyRootPrevious': adminKey,
          'core:id': suiteCoreId,
          'services:mfa:methods:totp:secretsKey': pins.services__mfa__methods__totp__secretsKey,
          'account:autoDeletion:transfer:identitySecretsKey': pins.account__autoDeletion__transfer__identitySecretsKey,
          'accountErasure:ledger:hmacKey': pins.accountErasure__ledger__hmacKey
        }),
        coreId: suiteCoreId,
        log: () => {},
        warn: () => {}
      });
      const finished = runCli('keys.js', ['change-root', 'finish', ...ignoring(others, true)], S1());
      assert.equal(finished.status, 0, finished.stdout + finished.stderr);

      // The restore under S2: refused by the ledger (pinned key), then restored on purpose.
      const refused = runCli('backup.js', ['--restore', dir, '--user', username, '--overwrite'], S2());
      assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
      assert.match(refused.stdout + refused.stderr, /eras/i);
      const restored = runCli('backup.js', ['--restore', dir, '--user', username, '--overwrite', '--restore-erased'], S2());
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);

      // No access row left under the previous root's key; a master under S2 starts and serves the restored token.
      const tokens = runCli('access-tokens.js', ['status'], S2());
      assert.equal(tokens.status, 0, tokens.stdout + tokens.stderr);
      const status = yaml.load(tokens.stdout);
      assert.equal(status.kid, createTokenProtection(NEW_ROOT).kid);
      assert.equal(Object.keys(status.accesses?.sealedOtherKeys ?? {}).includes(createTokenProtection(adminKey).kid), false,
        'the restore wrote access rows under the previous root:\n' + tokens.stdout);
      await assertStarts(cores.a, S2(), 'a core under S2 after the restore');
      await assertServed(cores.a, username, token, 'the restored token is served under the new root');
      await stopMaster(cores.a);
    } finally {
      if (userId != null) await platformDB.deletePlatformKv(LEDGER_PREFIX + userIdHash(ledgerKey(r1), userId));
      await restore();
    }
  });
});
