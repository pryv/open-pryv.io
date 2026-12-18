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
/* global initTests, initCore, assert */

/**
 * A declared change of the key root on this engine's stores, through the
 * command-line tools: the pins first, `bin/keys.js change-root begin`, the
 * token re-key of the core (`bin/access-tokens.js rekey
 * --from-key-root-previous`), the platform secret rows and the telemetry
 * headers read under the previous root until `bin/platform-config.js secrets
 * rekey --from-key-root-previous` seals them again, then `finish`; the
 * refusals on the way and `abort`. No output holds a root, a pinned key or a
 * secret value.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { getConfigSync } = require('@pryv/boiler');
const { childStorageEngineEnv, withMemoryConfig } = require('test-helpers');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
const { keyRootCheck } = require('business/src/keys/keyRoot.ts');
const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');
const otlp = require('business/src/observability/otlpHeaders.ts');
const pc = require('business/src/platformConfig/index.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const NEW_ROOT = 'krca-the-new-key-root-' + 'n3W'.repeat(10);
const SMS_KEY = 'services.mfa.methods.sms.endpoints';
const CANARY = 'krca-canary-' + 'c4n'.repeat(6);

describe('[KRCA] a declared change of the key root, through the tools', function () {
  this.timeout(0);

  let platformDB, config, adminKey, coreId, row, tmp, pins, others, outputs;

  function runCli (file, args, env = {}) {
    const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', file), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...childStorageEngineEnv(), core__id: coreId, ...env },
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 1e8
    });
    const out = { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    outputs.push(out.stdout + '\n' + out.stderr);
    return out;
  }

  // The configurations: S0 the root in effect today (the admin key, set as auth.keyRoot), S1 the new root with the
  // previous one and the pins, S1' the way back.
  const S0 = () => ({ auth__keyRoot: adminKey });
  const S1 = (extra = {}) => ({ auth__keyRoot: NEW_ROOT, auth__keyRootPrevious: adminKey, ...pins, ...extra });
  const S1back = () => ({ auth__keyRoot: adminKey, auth__keyRootPrevious: NEW_ROOT, ...pins });
  // --ignore-core for the other cores a former test registered (core-info rows), --force with it for finish and abort.
  const ignoring = (force) => others.length === 0 ? [] : [...(force ? ['--force'] : []), ...others.flatMap((id) => ['--ignore-core', id])];

  const reader = (values) => ({ get: (p) => values[p], getLocal: (p) => values[p] });

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    config = getConfigSync();
    adminKey = config.get('auth:adminAccessKey');
    coreId = require('platform').platform.coreId;
    outputs = [];
    // The row and this core's progress row, as the master's start writes them.
    await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
    row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    others = (await platformDB.getAllCoreInfos()).map((c) => c?.id).filter((id) => typeof id === 'string' && id !== coreId);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krca-'));
    // P2: the pins, made under the root in effect.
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

  async function restore () {
    await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
    await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
    for (const prefix of [pc.ROW_PREFIX, pc.HISTORY_PREFIX]) {
      for (const { key } of await platformDB.listPlatformKvEntries(prefix)) await platformDB.deletePlatformKv(key);
    }
    await platformDB.deleteObservabilityValue('otlp-headers');
    await pc.loadScope(config, platformDB, coreId);
  }

  after(async () => {
    await restore();
    fs.rmSync(tmp, { recursive: true, force: true });
    // No output holds a root, a pinned key or the canary.
    const secrets = [adminKey, NEW_ROOT, ...Object.values(pins ?? {}), CANARY];
    for (const out of outputs) for (const s of secrets) assert.ok(!out.includes(s), 'an output holds a secret');
  });

  it('[KRCA2] the refusals: a tool under the new root before begin, begin without the pins, finish with nothing declared, pin under the new root', async () => {
    const before = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const early = runCli('access-tokens.js', ['status'], S1());
    assert.equal(early.status, 1, early.stdout + early.stderr);
    assert.match(early.stderr, /no change of the key root is declared: run `node bin\/keys\.js change-root begin`/);
    const noPins = runCli('keys.js', ['change-root', 'begin', ...ignoring(false)], { auth__keyRoot: NEW_ROOT, auth__keyRootPrevious: adminKey });
    assert.equal(noPins.status, 2, noPins.stdout + noPins.stderr);
    assert.match(noPins.stderr, /services\.mfa\.methods\.totp\.secretsKey is not set: pin it first/);
    const nothing = runCli('keys.js', ['change-root', 'finish'], S1());
    assert.equal(nothing.status, 2, nothing.stdout + nothing.stderr);
    assert.match(nothing.stderr, /no change of the key root is declared/);
    const pinNew = runCli('keys.js', ['pin', '--out', path.join(tmp, 'pin-new.yml')], { auth__keyRoot: NEW_ROOT, auth__keyRootPrevious: adminKey });
    assert.equal(pinNew.status, 1);
    assert.match(pinNew.stderr, /auth\.keyRootPrevious is set: a pin from the root in effect would hold keys of the new root/);
    assert.ok(!fs.existsSync(path.join(tmp, 'pin-new.yml')));
    assert.equal(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW), before, 'the row is unchanged');
  });

  it('[KRCA1] the whole change on one core: begin, token re-key, the platform rows read under the previous root, sealed again, finish', async () => {
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck(NEW_ROOT);
    const smsValue = { single: { url: 'https://sms.example.com/send', method: 'POST', headers: { authorization: 'Bearer ' + CANARY } } };
    await restore();
    try {
      // Data under the root in effect: a platform secret row and the telemetry headers.
      await pc.setEntry(platformDB, SMS_KEY, smsValue, { kind: 'cli', coreId }, { seal: pc.writeSealer('platform', coreId, reader({ 'auth:keyRoot': adminKey, 'core:id': coreId })) });
      await platformDB.setObservabilityValue('otlp-headers', otlp.sealHeaders(otlp.headersKey(adminKey), { 'x-api-key': 'h-' + CANARY }, 'https://otlp.example.com'));

      // begin, from an S1 configuration: the cores keep running under the previous root.
      const begun = runCli('keys.js', ['change-root', 'begin', ...ignoring(false)], S1());
      assert.equal(begun.status, 0, begun.stdout + begun.stderr);
      assert.match(begun.stdout, /Declared a change of the key root, from check value [0-9a-f]{16} to [0-9a-f]{16}/);
      const declared = JSON.parse(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW));
      assert.deepEqual([declared.v, declared.checks, declared.change.from, declared.change.to], [1, [c1, c2], c1, c2]);
      const status = runCli('keys.js', ['change-root', 'status', '--json'], S1());
      assert.equal(status.status, 0, status.stderr);
      const block = JSON.parse(status.stdout);
      assert.equal(block.thisCore, 'new-root');
      assert.equal(block.cores.find((c) => c.id === coreId).runsUnder, 'from', 'this core still runs under the previous root');
      assert.equal(block.platformRowsUnderPrevious, 1);
      assert.equal(block.telemetryHeaders, 'resealed');
      const keysStatus = runCli('keys.js', ['status'], S1());
      assert.equal(keysStatus.status, 0, keysStatus.stdout + keysStatus.stderr);
      assert.match(keysStatus.stdout, /Previous key root: auth\.keyRootPrevious, check value [0-9a-f]{16}, a root this platform records/);
      assert.match(keysStatus.stdout, /totp: dedicated key \(services\.mfa\.methods\.totp\.secretsKey\), pinned from the previous root/);
      assert.match(keysStatus.stdout, /Change of the key root: declared/);

      // The core switched to S1: its tokens re-keyed from the previous root (core stopped), then its start matches.
      const rekeyed = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], S1());
      assert.ok([0, 2].includes(rekeyed.status), rekeyed.stdout + rekeyed.stderr);
      assert.match(rekeyed.stdout, /Re-keyed \d+ access row\(s\)/);
      const tokens = runCli('access-tokens.js', ['status'], S1());
      assert.equal(tokens.status, 0, tokens.stdout + tokens.stderr);
      const tokenStatus = yaml.load(tokens.stdout);
      assert.equal(tokenStatus.kid, createTokenProtection(NEW_ROOT).kid, 'the configured key is the new root\'s');
      assert.equal(Object.keys(tokenStatus.accesses?.sealedOtherKeys ?? {}).includes(createTokenProtection(adminKey).kid), false, 'no access row left under the previous root');
      const s1 = {
        'auth:keyRoot': NEW_ROOT,
        'auth:keyRootPrevious': adminKey,
        'core:id': coreId,
        'services:mfa:methods:totp:secretsKey': pins.services__mfa__methods__totp__secretsKey,
        'account:autoDeletion:transfer:identitySecretsKey': pins.account__autoDeletion__transfer__identitySecretsKey,
        'accountErasure:ledger:hmacKey': pins.accountErasure__ledger__hmacKey
      };
      assert.equal((await keyRootAtBoot({ kv: platformDB, config: reader(s1), coreId, log: () => {}, warn: () => {} })).runsUnder, 'to');

      // Before the re-key of the platform rows: the secret applies on S1, not on S2; the headers open on S1.
      await withMemoryConfig({ 'auth:keyRoot': NEW_ROOT, 'auth:keyRootPrevious': adminKey }, async () => {
        assert.equal((await pc.notAppliedRows(config, platformDB)).get(SMS_KEY), undefined, 'the previous root opens it');
      });
      await withMemoryConfig({ 'auth:keyRoot': NEW_ROOT, 'auth:keyRootPrevious': '' }, async () => {
        assert.equal((await pc.notAppliedRows(config, platformDB)).get(SMS_KEY)?.reason, 'secret-key');
      });
      assert.ok(otlp.openHeadersWithAny(otlp.headersKeys(reader(s1)), await platformDB.getObservabilityValue('otlp-headers')) != null);

      // finish refused while a row is under the previous root
      const early = runCli('keys.js', ['change-root', 'finish', ...ignoring(true)], S1());
      assert.equal(early.status, 2, early.stdout + early.stderr);
      assert.match(early.stderr, /1 platform secret row\(s\) are still sealed under the previous root/);
      // the re-key: a dry run, then for real
      const dry = runCli('platform-config.js', ['secrets', 'rekey', '--from-key-root-previous', '--dry-run'], S1());
      assert.equal(dry.status, 0, dry.stdout + dry.stderr);
      assert.match(dry.stdout, /platform rows: 1 would be sealed again/);
      const sealed = runCli('platform-config.js', ['secrets', 'rekey', '--from-key-root-previous'], S1());
      assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
      assert.match(sealed.stdout, /telemetry headers: sealed again/);

      const finished = runCli('keys.js', ['change-root', 'finish', ...ignoring(true)], S1());
      assert.equal(finished.status, 0, finished.stdout + finished.stderr);
      assert.match(finished.stdout, /Finished the change of the key root/);
      const after = JSON.parse(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW));
      assert.deepEqual([after.checks, after.changed.from, after.change], [[c2], c1, undefined]);

      // S2: everything reads under the new root and the pins.
      await withMemoryConfig({ 'auth:keyRoot': NEW_ROOT, 'auth:keyRootPrevious': '' }, async () => {
        assert.equal((await pc.notAppliedRows(config, platformDB)).get(SMS_KEY), undefined, 'sealed again under the new root');
      });
      assert.equal(otlp.openHeaders(otlp.headersKey(NEW_ROOT), await platformDB.getObservabilityValue('otlp-headers')).headers['x-api-key'], 'h-' + CANARY);
      // a core left under the previous root is refused, with the way out
      const forgotten = runCli('access-tokens.js', ['status'], S0());
      assert.equal(forgotten.status, 1);
      assert.match(forgotten.stderr, /This platform changed its key root/);

      // the steps are in the platform trail
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
        const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
        const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
        const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.keyRoot.change'] }]] }] }))
          .map((e) => JSON.stringify(e.content));
        assert.ok(records.some((r) => r.includes('"step":"begin"')) && records.some((r) => r.includes('"step":"finish"')), JSON.stringify(records));
        assert.ok(records.every((r) => !r.includes(NEW_ROOT) && !r.includes(adminKey)), 'a root in the trail');
      }
    } finally {
      // Back to the suite's root: the row first (the tool checks it), then the tokens.
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
      const back = runCli('access-tokens.js', ['rekey', '--from-key-root-previous'], S1back());
      assert.ok([0, 2].includes(back.status), back.stdout + back.stderr);
      await restore();
    }
    const tokens = runCli('access-tokens.js', ['status']);
    assert.equal(tokens.status, 0, tokens.stdout + tokens.stderr);
    assert.equal(Object.keys(yaml.load(tokens.stdout).accesses?.sealedOtherKeys ?? {}).includes(createTokenProtection(NEW_ROOT).kid), false, 'the tokens are back under the suite\'s root');
  });

  it('[KRCA3] abort: declared, then abandoned from the previous root with the new one as previous; the row records the previous root only', async () => {
    try {
      const begun = runCli('keys.js', ['change-root', 'begin', ...ignoring(false)], S1());
      assert.equal(begun.status, 0, begun.stdout + begun.stderr);
      // from S1 (the new root in effect): refused
      const wrongSide = runCli('keys.js', ['change-root', 'abort', ...ignoring(true)], S1());
      assert.equal(wrongSide.status, 2);
      assert.match(wrongSide.stderr, /does not run under the previous root/);
      const aborted = runCli('keys.js', ['change-root', 'abort', ...ignoring(true)], S1back());
      assert.equal(aborted.status, 0, aborted.stdout + aborted.stderr);
      assert.match(aborted.stdout, /Aborted the change of the key root/);
      const now = JSON.parse(await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW));
      assert.deepEqual([now.checks, now.change, now.changed], [[keyRootCheck(adminKey)], undefined, undefined]);
      // the suite's own configuration matches again
      assert.equal(runCli('access-tokens.js', ['status']).status, 0);
    } finally {
      await restore();
    }
  });
});
