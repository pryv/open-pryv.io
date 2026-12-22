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

/**
 * The previous key root `auth.keyRootPrevious`, the per-core progress rows of
 * the key-root check, the release from which `auth.keyRoot` is mandatory, and
 * a declared change of the key root (`bin/keys.js change-root`): the row
 * holding both roots, the starts and tools during and after it, the pins it
 * needs, the read of the platform rows and of the boot cache under the
 * previous root.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  readKeyRootPrevious, describeKeyRoot, keyRootCheck, KEY_ROOT_MANDATORY_FROM, KEY_ROOT_UNSET_PROBLEM,
  KEY_ROOT_PREVIOUS_IS_ADMIN_KEY_WARNING
} = require('../../src/keys/keyRoot.ts');
const {
  keyRootAtBoot, keyRootBeforeTool, verifyKeyRoot, parseProgressRow, keyRootProgressRowKey, KEY_ROOT_CHECK_ROW,
  KEY_ROOT_PROGRESS_PREFIX, KEY_ROOT_CHANGE_NOT_DECLARED, KEY_ROOT_PREVIOUS_NOT_RECORDED, KEY_ROOT_MISMATCH_ERROR_NAME,
  KEY_ROOT_PREVIOUS_BEFORE_RECORDING
} = require('../../src/keys/keyRootGuard.ts');
const { peerAuthConfigProblems } = require('../../src/auth/peerSignature.ts');
const { setupChecks } = require('../../src/admin/setupChecks.ts');

const configOf = (values) => ({ get: (key) => values[key] });

// Loaded lazily by the declared-change tests (the purpose modules read the configuration library).
function changeModules () {
  return {
    guard: require('../../src/keys/keyRootGuard.ts'),
    keyRoot: require('../../src/keys/keyRoot.ts'),
    keyStatus: require('../../src/keys/keyStatus.ts'),
    secrets: require('../../src/platformConfig/secrets.ts'),
    bootCache: require('../../src/platformConfig/bootCache.ts'),
    otlp: require('../../src/observability/otlpHeaders.ts'),
    TOTP: require('../../src/mfa/totpKeys.ts').TOTP_KEY_PURPOSE,
    IDENTITY: require('../../src/autoDeletion/state.ts').IDENTITY_KEY_PURPOSE,
    LEDGER: require('../../src/erasureLedger/index.ts').LEDGER_KEY_PURPOSE
  };
}

const R1 = 'the-root-in-effect-today-0123456789abcd';
const R2 = 'the-new-key-root-0123456789abcdef012345';
const ADMIN = 'an-admin-key-0123456789abcdef01234567';

function memoryKv (rows = new Map()) {
  const counts = { writes: 0 };
  return {
    rows,
    counts,
    async getPlatformKv (key) { return rows.has(key) ? rows.get(key) : null; },
    async setPlatformKvIfAbsent (key, value) {
      if (rows.has(key)) return false;
      counts.writes++;
      rows.set(key, value);
      return true;
    },
    async setPlatformKv (key, value) { counts.writes++; rows.set(key, value); }
  };
}

async function boot (kv, config, coreId = 'core-a', release = '2.0.0-rc.110') {
  const out = { log: [], warn: [] };
  const status = await keyRootAtBoot({ kv, config, coreId, release, now: 1000, log: (m) => out.log.push(m), warn: (m) => out.warn.push(m) });
  return { status, ...out };
}

async function refusal (promise) {
  try { await promise; } catch (err) { return err; }
  assert.fail('should have been refused');
}

// Each read of the key-root row notes, for this process, the roots it records (the platform rows read under the previous root only while recorded).
const forgetRecorded = () => require('../../src/keys/keyRoot.ts').forgetRecordedKeyRootsForTests();

describe('[KRC] the previous key root and the progress rows', () => {
  beforeEach(forgetRecorded);
  after(forgetRecorded);

  it('[KRC1] readKeyRootPrevious; describeKeyRoot problems and warnings of auth.keyRootPrevious (no length rule), no value in a message', () => {
    assert.equal(readKeyRootPrevious(configOf({})), null);
    assert.equal(readKeyRootPrevious(configOf({ 'auth:keyRootPrevious': '' })), null);
    assert.deepEqual(readKeyRootPrevious(configOf({ 'auth:keyRootPrevious': R1 })), { ikm: R1 });
    assert.throws(() => readKeyRootPrevious(configOf({ 'auth:keyRootPrevious': 42 })), /auth\.keyRootPrevious must be a string/);

    const problemsOf = (values, production = false) => describeKeyRoot(configOf({ 'auth:adminAccessKey': ADMIN, ...values }), { production }).problems;
    // set while auth.keyRoot is not (the admin key would be the new root)
    assert.match(problemsOf({ 'auth:keyRootPrevious': R1 }).join('\n'), /auth\.keyRootPrevious is set while auth\.keyRoot is not/);
    assert.match(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R2 }).join('\n'), /auth\.keyRootPrevious must differ from auth\.keyRoot/);
    assert.match(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': 42 }).join('\n'), /auth\.keyRootPrevious must be a string/);
    assert.match(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': 'REPLACE ME' }).join('\n'), /auth\.keyRootPrevious is a placeholder value/);
    // the same placeholder rule as the bootstrap bundle's: a value that boots is one a bundle carries
    assert.match(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': 'REPLACE_WITH_THE_FORMER_ROOT' }).join('\n'), /auth\.keyRootPrevious is a placeholder value/);
    // no length rule: a short legacy admin key may be the previous root, also in production
    assert.deepEqual(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': 'legacy' }, true), []);
    assert.deepEqual(problemsOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }, true), []);
    // the admin key still holding the previous root: a warning
    const admin = describeKeyRoot(configOf({ 'auth:adminAccessKey': R1, 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }));
    assert.deepEqual(admin.problems, []);
    assert.deepEqual(admin.warnings, [KEY_ROOT_PREVIOUS_IS_ADMIN_KEY_WARNING]);
    for (const report of [admin, describeKeyRoot(configOf({ 'auth:adminAccessKey': ADMIN, 'auth:keyRootPrevious': R1 }))]) {
      const text = report.problems.concat(report.warnings).join('\n');
      for (const s of [R1, R2, ADMIN]) assert.ok(!text.includes(s), 'no value in a message');
    }
    // cluster.peerKey must differ from it too
    const peer = peerAuthConfigProblems((k) => ({ 'cluster:peerKey': R1, 'auth:keyRootPrevious': R1 })[k]);
    assert.ok(peer.some((p) => /cluster\.peerKey must differ from auth\.keyRootPrevious/.test(p.message)), JSON.stringify(peer));
  });

  it('[KRC3] the start writes its progress row after a match (check, previous, release), never on a refusal, never from a tool; a failed write only warns', async () => {
    const kv = memoryKv();
    const first = await boot(kv, configOf({ 'auth:keyRoot': R1 }), 'core-a');
    assert.equal(first.status.state, 'match');
    assert.equal(keyRootProgressRowKey('core-a'), KEY_ROOT_PROGRESS_PREFIX + 'core-a');
    assert.equal(keyRootProgressRowKey(null), 'key-root/core/single');
    assert.deepEqual(parseProgressRow(kv.rows.get('key-root/core/core-a')), { v: 1, check: keyRootCheck(R1), previous: null, release: '2.0.0-rc.110', at: 1000 });
    // every start writes it again (another release)
    await boot(kv, configOf({ 'auth:keyRoot': R1 }), 'core-a', '2.0.0-rc.111');
    assert.equal(parseProgressRow(kv.rows.get('key-root/core/core-a')).release, '2.0.0-rc.111');
    // a single core without core.id
    await boot(kv, configOf({ 'auth:keyRoot': R1 }), null);
    assert.ok(kv.rows.has('key-root/core/single'));

    // a refusal writes nothing
    const before = new Map(kv.rows);
    const refused = await refusal(boot(kv, configOf({ 'auth:keyRoot': R2 }), 'core-b'));
    assert.equal(refused.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.deepEqual(kv.rows, before);
    assert.equal(kv.rows.has('key-root/core/core-b'), false);

    // a tool never writes one
    const writes = kv.counts.writes;
    assert.equal((await keyRootBeforeTool({ kv, config: configOf({ 'auth:keyRoot': R1 }), tool: 'bin/x.js', warn: () => {} })).state, 'match');
    assert.equal(kv.counts.writes, writes);

    // a row holding no root, no derived key
    for (const value of kv.rows.values()) assert.ok(!value.includes(R1) && !value.includes(R2));

    // a store whose write fails: the start passes with a warning
    const failing = { ...memoryKv(), async setPlatformKv () { throw new Error('store busy'); } };
    const res = await boot(failing, configOf({ 'auth:keyRoot': R1 }), 'core-c');
    assert.equal(res.status.state, 'match');
    assert.match(res.warn.join('\n'), /the progress row key-root\/core\/core-c could not be written \(store busy\)/);
    // a store without the primitive: nothing written, no warning
    const bare = memoryKv();
    delete bare.setPlatformKv;
    assert.deepEqual((await boot(bare, configOf({ 'auth:keyRoot': R1 }))).warn, []);

    assert.equal(parseProgressRow('not json'), null);
    assert.equal(parseProgressRow(JSON.stringify({ v: 2, check: 'x' })), null);
  });

  it('[KRC3a] a change not declared yet: the new root with the recorded root as previous is refused (start and tools), naming `change-root begin` and the way back; an unrecorded previous root only warns', async () => {
    const kv = memoryKv();
    await boot(kv, configOf({ 'auth:keyRoot': R1 }), 'core-a');
    const s1 = configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 });
    assert.deepEqual(await verifyKeyRoot(kv, s1), { state: 'mismatch', source: 'keyRoot', check: keyRootCheck(R2), previous: 'recorded' });
    const atStart = await refusal(boot(kv, s1, 'core-b'));
    assert.equal(atStart.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.ok(atStart.message.includes(KEY_ROOT_CHANGE_NOT_DECLARED), atStart.message);
    assert.match(KEY_ROOT_CHANGE_NOT_DECLARED, /node bin\/keys\.js change-root begin/);
    assert.match(atStart.message, /Refusing to start/);
    const byTool = await refusal(keyRootBeforeTool({ kv, config: s1, tool: 'bin/x.js', warn: () => {} }));
    assert.ok(byTool.message.includes(KEY_ROOT_CHANGE_NOT_DECLARED), byTool.message);
    for (const err of [atStart, byTool]) for (const s of [R1, R2]) assert.ok(!err.message.includes(s));
    assert.equal(kv.rows.has('key-root/core/core-b'), false);
    // a previous root the row does not record, with the recorded root in effect: runs, with a warning
    const stray = configOf({ 'auth:keyRoot': R1, 'auth:keyRootPrevious': R2 });
    const res = await boot(kv, stray, 'core-c');
    assert.equal(res.status.state, 'match');
    assert.equal(res.status.previous, 'not-recorded');
    assert.ok(res.warn.some((w) => w.includes(KEY_ROOT_PREVIOUS_NOT_RECORDED)));
    assert.equal(parseProgressRow(kv.rows.get('key-root/core/core-c')).previous, null, 'an unrecorded previous root is not written to the store');
    const toolWarnings = [];
    await keyRootBeforeTool({ kv, config: stray, tool: 'bin/x.js', warn: (m) => toolWarnings.push(m) });
    assert.ok(toolWarnings.some((w) => w.startsWith('bin/x.js: ' + KEY_ROOT_PREVIOUS_NOT_RECORDED)));
    // neither a new root without its previous one nor the row moved
    const row = kv.rows.get(KEY_ROOT_CHECK_ROW);
    assert.deepEqual(JSON.parse(row).checks, [keyRootCheck(R1)]);
    // the first start of a platform with a previous root set: refused, nothing recorded
    const fresh = memoryKv();
    const first = await refusal(boot(fresh, stray, 'core-a'));
    assert.equal(first.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.equal(first.message, KEY_ROOT_PREVIOUS_BEFORE_RECORDING);
    for (const s of [R1, R2]) assert.ok(!first.message.includes(s));
    assert.equal(fresh.rows.size, 0, 'neither the check row nor a progress row');
    // a tool with an absent row and a previous root set still runs, with its note
    const notes = [];
    assert.equal((await keyRootBeforeTool({ kv: fresh, config: stray, tool: 'bin/x.js', warn: (m) => notes.push(m) })).state, 'absent');
    assert.ok(notes.some((w) => w.includes('the key root is not checked')));
    // without auth.keyRootPrevious the same start records the root
    assert.equal((await boot(fresh, configOf({ 'auth:keyRoot': R1 }), 'core-a')).status.state, 'match');
    assert.deepEqual(JSON.parse(fresh.rows.get(KEY_ROOT_CHECK_ROW)).checks, [keyRootCheck(R1)]);
  });

  it('[KRC3c] the progress row holds the previous root\'s check value only when the platform row records it', async () => {
    const recordedRow = JSON.stringify({ v: 1, checks: [keyRootCheck(R1), keyRootCheck(R2)], writtenAt: 1, coreId: 'core-a' });
    const kv = memoryKv(new Map([[KEY_ROOT_CHECK_ROW, recordedRow]]));
    const res = await boot(kv, configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }), 'core-b');
    assert.equal(res.status.state, 'match');
    assert.equal(res.status.previous, 'recorded');
    assert.equal(parseProgressRow(kv.rows.get('key-root/core/core-b')).previous, keyRootCheck(R1));
  });

  it('[KRM1] auth.keyRoot is mandatory: unset is a problem (both modes) naming the release and the steps, the setup check is blocking, default-config.yml says it', () => {
    assert.match(KEY_ROOT_MANDATORY_FROM, /^2\.0\.0(-rc\.\d+)?$/);
    assert.ok(KEY_ROOT_UNSET_PROBLEM.includes('since ' + KEY_ROOT_MANDATORY_FROM + ' a core without it does not start'));
    assert.match(KEY_ROOT_UNSET_PROBLEM, /set auth\.keyRoot to the current value of auth\.adminAccessKey on every core and restart .*then rotate auth\.adminAccessKey/);
    for (const production of [false, true]) {
      const unset = describeKeyRoot(configOf({ 'auth:adminAccessKey': ADMIN }), { production });
      assert.deepEqual([unset.problems, unset.warnings, unset.source], [[KEY_ROOT_UNSET_PROBLEM], [], 'adminAccessKey']);
    }
    const check = setupChecks({ config: configOf({ 'auth:adminAccessKey': ADMIN }), certificates: [], pendingMigrations: 0, now: Date.now() })
      .find((c) => c.id === 'key-root');
    assert.equal(check.status, 'blocking');
    assert.ok(check.detail.includes(KEY_ROOT_MANDATORY_FROM), check.detail);
    assert.ok(!check.detail.includes(ADMIN), 'no value in the detail');
    const defaults = fs.readFileSync(path.resolve(__dirname, '../../../../config/default-config.yml'), 'utf8');
    assert.ok(defaults.includes('REQUIRED since ' + KEY_ROOT_MANDATORY_FROM + ': a core without it does'), 'default-config.yml names the release');
    // no admin key and no root: nothing derived, no key-root problem (the admin key is required elsewhere)
    assert.deepEqual(describeKeyRoot(configOf({})).problems, []);
  });

  it('[KRM3] a command-line tool refuses a configuration without auth.keyRoot, before it reads the store; with the root it runs', async () => {
    const reads = [];
    const kv = { getPlatformKv: async (k) => { reads.push(k); return null; }, getCoreRow: async (p, k) => { reads.push(p + k); return null; } };
    await assert.rejects(keyRootBeforeTool({ kv, config: configOf({ 'auth:adminAccessKey': ADMIN }), tool: 'bin/krm3.js', warn: () => {} }),
      (err) => err.name === 'KeyRootMismatchError' && err.message.startsWith('bin/krm3.js: ' + KEY_ROOT_UNSET_PROBLEM) && !err.message.includes(ADMIN));
    assert.deepEqual(reads, [], 'the store was not read');
    const status = await keyRootBeforeTool({ kv, config: configOf({ 'auth:adminAccessKey': ADMIN, 'auth:keyRoot': R1 }), tool: 'bin/krm3.js', warn: () => {} });
    assert.equal(status.state, 'absent');
  });
});

describe('[KRC] a declared change of the key root', () => {
  beforeEach(forgetRecorded);
  after(forgetRecorded);

  /** A store with the compare-and-set and the listing a change needs (as the platform store has them). */
  function changeKv (rows = new Map()) {
    const kv = memoryKv(rows);
    kv.counts.replaced = 0;
    kv.replacePlatformKvIfValue = async (key, expected, next) => {
      if (rows.get(key) !== expected) return false;
      kv.counts.replaced++;
      if (next == null) rows.delete(key);
      else rows.set(key, next);
      return true;
    };
    kv.listPlatformKvEntries = async (prefix) => [...rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    return kv;
  }

  /** The three dedicated keys a root derives (a pin made under it). */
  function pinsOf (ikm) {
    const { keyRoot, TOTP, IDENTITY, LEDGER } = changeModules();
    return {
      'services:mfa:methods:totp:secretsKey': keyRoot.deriveFromRoot(ikm, TOTP).toString('base64'),
      'account:autoDeletion:transfer:identitySecretsKey': keyRoot.deriveFromRoot(ikm, IDENTITY).toString('base64'),
      'accountErasure:ledger:hmacKey': keyRoot.deriveFromRoot(ikm, LEDGER).toString('base64')
    };
  }

  const S0 = (extra = {}) => configOf({ 'auth:keyRoot': R1, ...extra });
  const S1 = (extra = {}) => configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1, ...pinsOf(R1), ...extra });
  const S2 = (extra = {}) => configOf({ 'auth:keyRoot': R2, ...pinsOf(R1), ...extra });
  const S1back = (extra = {}) => configOf({ 'auth:keyRoot': R1, 'auth:keyRootPrevious': R2, ...pinsOf(R1), ...extra });
  const c1 = () => keyRootCheck(R1);
  const c2 = () => keyRootCheck(R2);

  /** A platform recorded under R1 with the progress rows of `cores` under R1. */
  async function recorded (cores = ['core-a']) {
    const kv = changeKv();
    for (const id of cores) await boot(kv, S0(), id);
    return kv;
  }

  function noSecretIn (text) {
    for (const s of [R1, R2, ...Object.values(pinsOf(R1)), ...Object.values(pinsOf(R2))]) assert.ok(!text.includes(s), 'a secret in: ' + text);
  }

  it('[KRC2] begin: refused (nothing written) without the previous root, on another recorded root, without the pins, with a core not reported, twice; else the row holds both roots (v 1) and an earlier release\'s parser accepts it', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a', 'core-b']);
    const before = kv.rows.get(KEY_ROOT_CHECK_ROW);
    const refusedWith = async (config, re, opts = {}) => {
      const err = await refusal(guard.declareKeyRootChange({ kv, config, coreIds: ['core-a', 'core-b'], coreId: 'core-a', ...opts }));
      assert.equal(err.name, guard.KEY_ROOT_CHANGE_ERROR_NAME);
      assert.match(err.message, re);
      noSecretIn(err.message);
      assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), before, 'nothing written');
    };
    await refusedWith(configOf({ 'auth:keyRoot': R2, ...pinsOf(R1) }), /auth\.keyRootPrevious is not set/);
    await refusedWith(S1({ 'auth:keyRoot': 'short' }), /auth\.keyRoot is shorter|auth\.keyRoot .*(short|length)/i);
    await refusedWith(S1({ 'auth:adminAccessKey': R2 }), /auth\.keyRoot equals auth\.adminAccessKey/);
    await refusedWith(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': ADMIN, ...pinsOf(R1) }), /auth\.keyRootPrevious is not the root this platform records/);
    // the pins: missing, or made from the new root
    await refusedWith(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }), /services\.mfa\.methods\.totp\.secretsKey is not set: pin it first/);
    await refusedWith(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1, ...pinsOf(R2) }), /accountErasure\.ledger\.hmacKey is derived from the new root/);
    // a core of the platform that has not reported (no start of this release)
    await refusedWith(S1(), /core core-c has not reported/, { coreIds: ['core-a', 'core-b', 'core-c'] });
    await refusedWith(S1(), /--ignore-core core-x: not a core of this platform/, { ignoreCores: ['core-x'] });
    // the compare-and-set lost to another writer
    const racing = changeKv(new Map(kv.rows));
    racing.replacePlatformKvIfValue = async () => false;
    const lost = await refusal(guard.declareKeyRootChange({ kv: racing, config: S1(), coreIds: ['core-a', 'core-b'], coreId: 'core-a' }));
    assert.match(lost.message, /the row moved meanwhile/);

    // declared: core-c passed with --ignore-core
    const res = await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a', 'core-b', 'core-c'], ignoreCores: ['core-c'], coreId: 'core-a', now: 2000 });
    const row = JSON.parse(kv.rows.get(KEY_ROOT_CHECK_ROW));
    assert.deepEqual(row, { v: 1, checks: [c1(), c2()], writtenAt: 2000, coreId: 'core-a', change: { from: c1(), to: c2(), startedAt: 2000, by: 'core-a' } });
    assert.deepEqual(res.change, row.change);
    noSecretIn(kv.rows.get(KEY_ROOT_CHECK_ROW));
    // twice: refused
    await refusal(guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a', 'core-b'], coreId: 'core-a' }))
      .then((err) => assert.match(err.message, /already declared/));

    // The parser and the check of an earlier release (its code, pinned here): v 1, both roots match.
    const earlierParse = (value) => {
      let r;
      try { r = JSON.parse(value); } catch { return null; }
      if (r == null || typeof r !== 'object' || r.v !== 1 || !Array.isArray(r.checks)) return null;
      if (!r.checks.every((c) => typeof c === 'string')) return null;
      return r;
    };
    const parsed = earlierParse(kv.rows.get(KEY_ROOT_CHECK_ROW));
    assert.ok(parsed != null, 'an earlier release reads the row');
    assert.ok(parsed.checks.includes(c1()) && parsed.checks.includes(c2()), 'a core of either root matches there');
  });

  it('[KRC3d] the starts and the tools during and after a change: every line of the table, the progress rows, the pins required under the new root', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a']);
    await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });

    // S0 under the declared change: runs, said in the log
    const s0 = await boot(kv, S0(), 'core-a');
    assert.equal(s0.status.state, 'match');
    assert.equal(s0.status.runsUnder, 'from');
    assert.ok(s0.log.some((l) => l.includes(guard.KEY_ROOT_CHANGE_FROM_INFO)));
    // S1: runs, its progress row names the new root and the previous one
    const s1 = await boot(kv, S1(), 'core-b');
    assert.equal(s1.status.state, 'match');
    assert.equal(s1.status.runsUnder, 'to');
    assert.deepEqual([parseProgressRow(kv.rows.get('key-root/core/core-b')).check, parseProgressRow(kv.rows.get('key-root/core/core-b')).previous], [c2(), c1()]);
    // S1 without the pins, or pinned from the new root: refused at start and by a tool, nothing written
    for (const config of [configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }), configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1, ...pinsOf(R2) })]) {
      const err = await refusal(boot(kv, config, 'core-c'));
      assert.equal(err.name, KEY_ROOT_MISMATCH_ERROR_NAME);
      assert.match(err.message, /runs under the new root \(or under the root of an earlier change\), but .*(is not set|is derived from (the new root|auth\.keyRoot))/);
      assert.match(err.message, /pin --from-previous-root/);
      noSecretIn(err.message);
      assert.equal(kv.rows.has('key-root/core/core-c'), false);
      const tool = await refusal(keyRootBeforeTool({ kv, config, tool: 'bin/x.js', warn: () => {} }));
      assert.match(tool.message, /^bin\/x\.js: a change of the key root is declared/);
      // bin/keys.js runs without them (it makes them), with a warning
      const warned = [];
      assert.equal((await keyRootBeforeTool({ kv, config, tool: 'bin/keys.js pin', warn: (m) => warned.push(m), pinsRequired: false })).state, 'match');
      assert.ok(warned.some((w) => /Pin them from the previous root first/.test(w)));
    }
    // S2 under the declared change: runs, warned that rows under the previous root do not open here
    const s2 = await boot(kv, S2(), 'core-d');
    assert.equal(s2.status.state, 'match');
    assert.ok(s2.warn.some((w) => w.includes(guard.KEY_ROOT_CHANGE_NO_PREVIOUS)));
    // S1' (the way back): runs under the previous root with the new one as previous; pins from the new root refused
    assert.equal((await boot(kv, S1back(), 'core-e')).status.runsUnder, 'from');
    await refusal(boot(kv, configOf({ 'auth:keyRoot': R1, 'auth:keyRootPrevious': R2, ...pinsOf(R2) }), 'core-e'));
    // a third root: refused, as before
    await refusal(boot(kv, configOf({ 'auth:keyRoot': ADMIN, ...pinsOf(R1) }), 'core-f'));

    // After finish: S1 warns (the previous root is no longer recorded), S2 runs, R1 is a forgotten core, the pins stay required
    await guard.settleKeyRootChange({
      kv,
      config: S1(),
      keep: 'to',
      coreIds: ['core-a'],
      ignoreCores: ['core-a'],
      force: true,
      coreId: 'core-b',
      platformRows: { resealable: 0, unopened: [], telemetry: 'none' }
    });
    const after = await boot(kv, S1(), 'core-b');
    assert.equal(after.status.previous, 'not-recorded');
    assert.ok(after.warn.some((w) => w.includes(KEY_ROOT_PREVIOUS_NOT_RECORDED)));
    assert.equal((await boot(kv, S2(), 'core-b')).status.state, 'match');
    const forgotten = await refusal(boot(kv, S0(), 'core-a'));
    assert.match(forgotten.message, /This platform changed its key root/);
    assert.match(forgotten.message, /rekey --from-key-root-previous/);
    const unpinned = await refusal(boot(kv, configOf({ 'auth:keyRoot': R2 }), 'core-b'));
    assert.match(unpinned.message, /is not set/);
    noSecretIn(forgotten.message + unpinned.message);
  });

  it('[KRC4] finish and abort: refused while a core runs under the other root, has not reported, or a platform row is left; --ignore-core only with --force; then the row records one root', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a', 'core-b']);
    await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a', 'core-b'], coreId: 'core-a' });
    const declared = kv.rows.get(KEY_ROOT_CHECK_ROW);
    const clean = { resealable: 0, unopened: [], telemetry: 'none' };
    const settle = (opts) => guard.settleKeyRootChange({ kv, config: S1(), keep: 'to', coreIds: ['core-a', 'core-b'], coreId: 'core-a', platformRows: clean, ...opts });
    const refusedWith = async (opts, re) => {
      const err = await refusal(settle(opts));
      assert.equal(err.name, guard.KEY_ROOT_CHANGE_ERROR_NAME);
      assert.match(err.message, re);
      noSecretIn(err.message);
      assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), declared, 'nothing written');
    };
    await refusedWith({}, /core core-a does not run under the new root \(it reports from\)/);
    await boot(kv, S1(), 'core-a');
    await refusedWith({}, /core core-b does not run under the new root/);
    await refusedWith({ ignoreCores: ['core-b'] }, /--ignore-core needs --force/);
    await refusedWith({ config: S0() }, /this configuration does not run under the new root/);
    await refusedWith({ config: S2() }, /auth\.keyRootPrevious is not the previous root here/);
    await boot(kv, S1(), 'core-b');
    // the platform rows left under the previous root, or opening under neither, or the telemetry headers
    await refusedWith({ platformRows: { ...clean, resealable: 2 } }, /2 platform secret row\(s\) are still sealed under the previous root: run `node bin\/platform-config\.js secrets rekey --from-key-root-previous`/);
    await refusedWith({ platformRows: { ...clean, unopened: ['services.x'] } }, /open under neither root \(services\.x\)/);
    await refusedWith({ platformRows: { ...clean, telemetry: 'resealed' } }, /telemetry headers are still sealed under the previous root/);
    await refusedWith({ platformRows: { ...clean, telemetry: 'unopened' } }, /telemetry headers open under neither root/);
    await refusedWith({ platformRows: { ...clean, telemetry: 'not-tried', failed: 1 } }, /did not complete/);
    await refusedWith({ platformRows: null }, /were not checked/);
    // abort from S1 (it runs under the new root): refused
    await refusedWith({ keep: 'from' }, /does not run under the previous root/);

    const res = await settle({ now: 3000 });
    assert.deepEqual(JSON.parse(kv.rows.get(KEY_ROOT_CHECK_ROW)), { v: 1, checks: [c2()], writtenAt: 3000, coreId: 'core-a', changed: { from: c1(), at: 3000 } });
    assert.equal(res.change.to, c2());
    await refusal(settle({})).then((err) => assert.match(err.message, /no change of the key root is declared/));

    // abort, the other way: every core back under R1 (S1'), then the row records R1 only
    const kv2 = await recorded(['core-a']);
    await guard.declareKeyRootChange({ kv: kv2, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });
    await boot(kv2, S1(), 'core-a');
    const abort = (opts) => guard.settleKeyRootChange({ kv: kv2, config: S1back(), keep: 'from', coreIds: ['core-a'], coreId: 'core-a', platformRows: clean, ...opts });
    await refusal(abort({})).then((err) => assert.match(err.message, /core core-a does not run under the previous root \(it reports to\)/));
    await boot(kv2, S1back(), 'core-a');
    await refusal(abort({ platformRows: { ...clean, resealable: 1 } })).then((err) => assert.match(err.message, /still sealed under the new root/));
    await abort({ now: 4000 });
    assert.deepEqual(JSON.parse(kv2.rows.get(KEY_ROOT_CHECK_ROW)), { v: 1, checks: [c1()], writtenAt: 4000, coreId: 'core-a' });
    // the state view: the cores and where they run
    const state = await guard.keyRootChangeState(kv, S2(), ['core-a', 'core-b']);
    assert.equal(state.change, null);
    assert.equal(state.changedFrom, c1());
    assert.deepEqual(state.cores.map((c) => [c.id, c.runsUnder]), [['core-a', 'recorded'], ['core-b', 'recorded']]);

    // The history of a finished change is kept through a later begin and its abort: the pins stay required, on both
    // sides of the later change (finish R1 -> R2, begin R2 -> R3, a start under R2 without the pins, abort, the same start).
    const R3 = 'a-third-key-root-0123456789abcdef012345678';
    const c3 = keyRootCheck(R3);
    const kv3 = await recorded(['core-a']);
    await guard.declareKeyRootChange({ kv: kv3, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });
    await boot(kv3, S1(), 'core-a');
    await guard.settleKeyRootChange({ kv: kv3, config: S1(), keep: 'to', coreIds: ['core-a'], coreId: 'core-a', platformRows: clean, now: 4500 });
    const T1 = (extra = {}) => configOf({ 'auth:keyRoot': R3, 'auth:keyRootPrevious': R2, ...pinsOf(R1), ...extra });
    const T1back = () => configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R3, ...pinsOf(R1) });
    await guard.declareKeyRootChange({ kv: kv3, config: T1(), coreIds: ['core-a'], coreId: 'core-a', now: 5000 });
    const during = JSON.parse(kv3.rows.get(KEY_ROOT_CHECK_ROW));
    assert.deepEqual([during.checks, during.change.from, during.change.to, during.changed], [[c2(), c3], c2(), c3, { from: c1(), at: 4500 }]);
    const middle = configOf({ 'auth:keyRoot': R2 });
    const startedMiddle = async () => {
      const err = await refusal(boot(kv3, middle, 'core-z'));
      assert.match(err.message, /services\.mfa\.methods\.totp\.secretsKey is not set/);
      noSecretIn(err.message);
      const tool = await refusal(keyRootBeforeTool({ kv: kv3, config: middle, tool: 'bin/x.js', warn: () => {} }));
      assert.match(tool.message, /is not set/);
      assert.equal(kv3.rows.has('key-root/core/core-z'), false);
    };
    await startedMiddle();
    // the middle root pinned from itself: refused; with the pins of R1: runs (the from side of the change)
    assert.match((await refusal(boot(kv3, configOf({ 'auth:keyRoot': R2, ...pinsOf(R2) }), 'core-z'))).message, /is derived from auth\.keyRoot \(pinned after the change/);
    assert.equal((await boot(kv3, S2(), 'core-a')).status.runsUnder, 'from');
    // the new side: the pins of R1 run; pins derived from R2 (the previous root here) or from R3 are refused
    assert.equal((await boot(kv3, T1(), 'core-b')).status.runsUnder, 'to');
    for (const pinned of [pinsOf(R2), pinsOf(R3)]) await refusal(boot(kv3, T1(pinned), 'core-c'));
    assert.equal(kv3.rows.has('key-root/core/core-c'), false);
    // each refusal names the root its pins come from: auth.keyRootPrevious, or the new root
    assert.match((await refusal(boot(kv3, T1(pinsOf(R2)), 'core-c'))).message, /secretsKey is derived from auth\.keyRootPrevious, which is not the root its data was written under/);
    assert.match((await refusal(boot(kv3, T1(pinsOf(R3)), 'core-c'))).message, /secretsKey is derived from auth\.keyRoot /);
    // abort: the history stays, and so does the rule
    await guard.settleKeyRootChange({ kv: kv3, config: T1back(), keep: 'from', coreIds: ['core-a'], coreId: 'core-a', platformRows: clean, now: 6000 });
    assert.deepEqual(JSON.parse(kv3.rows.get(KEY_ROOT_CHECK_ROW)), { v: 1, checks: [c2()], writtenAt: 6000, coreId: 'core-a', changed: { from: c1(), at: 4500 } });
    await startedMiddle();
    // begin again with pins derived from R2 (the previous root, not the root the pinned data was written under): refused
    const fromMiddle = await refusal(guard.declareKeyRootChange({ kv: kv3, config: T1(pinsOf(R2)), coreIds: ['core-a'], coreId: 'core-a' }));
    assert.match(fromMiddle.message, /derived from auth\.keyRootPrevious, which is not the root its data was written under/);
    noSecretIn(fromMiddle.message);
    // a second finish keeps the root before the first change (`origin`): the pins are still those of R1
    await guard.declareKeyRootChange({ kv: kv3, config: T1(), coreIds: ['core-a'], coreId: 'core-a' });
    await boot(kv3, T1(), 'core-a');
    await guard.settleKeyRootChange({ kv: kv3, config: T1(), keep: 'to', coreIds: ['core-a'], coreId: 'core-a', platformRows: clean, now: 7000 });
    assert.deepEqual(JSON.parse(kv3.rows.get(KEY_ROOT_CHECK_ROW)).changed, { from: c2(), at: 7000, origin: c1() });
    const after2 = await verifyKeyRoot(kv3, configOf({ 'auth:keyRoot': R3, ...pinsOf(R1) }));
    assert.deepEqual([after2.state, after2.changedFrom, after2.pinsFrom], ['match', c2(), c1()]);
    assert.match((await refusal(boot(kv3, configOf({ 'auth:keyRoot': R3, ...pinsOf(R3) }), 'core-c'))).message, /is derived from auth\.keyRoot /);
    // nit: a former root with the new one as previous after finish is told it is a forgotten core, not to run begin
    const forgottenMsg = (await refusal(boot(kv3, configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R3, ...pinsOf(R1) }), 'core-c'))).message;
    assert.match(forgottenMsg, /This platform changed its key root/);
    assert.doesNotMatch(forgottenMsg, /run `node bin\/keys\.js change-root begin`/);
    // a core left under the root before the first of the two changes (`origin`) is told the same, at start and by a tool
    const originCore = configOf({ 'auth:keyRoot': R1, ...pinsOf(R1) });
    assert.match((await refusal(boot(kv3, originCore, 'core-c'))).message, /This platform changed its key root .* still runs under a former one/);
    assert.match((await refusal(keyRootBeforeTool({ kv: kv3, config: originCore, tool: 'bin/x.js', warn: () => {} }))).message, /This platform changed its key root/);
  });

  it('[KRLR2] the transfer links are mailed again while a change is declared (either side), and after it while auth.keyRootPrevious is set; the transfer-links rows and their state per core', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a', 'core-b']);
    // no change: nothing to mail again (a previous root that is not recorded changes nothing)
    assert.equal(await guard.transferLinksToRenew(kv, S0()), false);
    assert.equal(await guard.transferLinksToRenew(kv, S0({ 'auth:keyRootPrevious': 'a-stray-root-0123456789abcdef0123456' })), false);
    await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a', 'core-b'], coreId: 'core-a', now: 2000 });
    for (const cfg of [S0(), S1(), S2()]) assert.equal(await guard.transferLinksToRenew(kv, cfg), true);
    // a root that is not the platform's: never
    assert.equal(await guard.transferLinksToRenew(kv, configOf({ 'auth:keyRoot': 'a-root-of-another-platform-0123456789abc' })), false);
    for (const id of ['core-a', 'core-b']) await boot(kv, S1(), id);
    await guard.settleKeyRootChange({ kv, config: S1(), keep: 'to', coreIds: ['core-a', 'core-b'], coreId: 'core-a', platformRows: { resealable: 0, unopened: [], telemetry: 'none' }, now: 3000 });
    assert.equal(await guard.transferLinksToRenew(kv, S1()), true, 'finished, auth.keyRootPrevious still set');
    assert.equal(await guard.transferLinksToRenew(kv, S2()), false, 'finished, auth.keyRootPrevious removed');

    // the rows: one per core, plain writes; the state keeps the reports since a time, sums them, says when a core is missing
    await guard.writeTransferLinksRow(kv, 'core-a', { waiting: 2, renewed: 1, renews: true, at: 2500 });
    await guard.writeTransferLinksRow(kv, 'core-b', { waiting: 0, renewed: 0, renews: false, off: true, at: 1500 });
    await guard.writeTransferLinksRow(kv, null, { waiting: 1, renewed: 0, renews: true, at: 2600 });
    assert.deepEqual(guard.parseTransferLinksRow(kv.rows.get(guard.transferLinksRowKey('core-a'))), { v: 1, waiting: 2, renewed: 1, renews: true, at: 2500 });
    assert.equal(guard.transferLinksRowKey(''), 'key-root/links/single');
    assert.equal(guard.parseTransferLinksRow('{"v":2,"waiting":1,"at":1}'), null);
    assert.equal(guard.parseTransferLinksRow('not json'), null);
    const since = await guard.transferLinksState(kv, ['core-a', 'core-b'], 2000);
    assert.deepEqual(since.cores.map((c) => [c.id, c.report?.waiting ?? null]), [['core-a', 2], ['core-b', null], ['single', 1]]);
    assert.deepEqual([since.waiting, since.complete], [3, false], 'core-b reported before the change: not counted');
    const any = await guard.transferLinksState(kv, ['core-a', 'core-b'], 0);
    assert.deepEqual([any.waiting, any.complete, any.cores.find((c) => c.id === 'core-b').report.off], [3, true, true]);
    // the state view gives the time of the finish (the reports after it)
    assert.equal((await guard.keyRootChangeState(kv, S2(), ['core-a', 'core-b'])).changedAt, 3000);
    // the progress rows are not mistaken for transfer-links rows, nor the reverse
    assert.deepEqual((await guard.keyRootChangeState(kv, S2(), ['core-a', 'core-b'])).cores.map((c) => c.id), ['core-a', 'core-b']);
  });

  it('[KRLR4] a transfer-links report counts only when made after the core\'s last start; a core that cannot mail links again, in a dry run, with accounts not processed or a mail kind off is never done; released once auth.keyRootPrevious is removed after a finished change', async () => {
    const { guard } = changeModules();
    const ids = ['core-a', 'core-b'];
    const startAt = (config, coreId, now) => keyRootAtBoot({ kv, config, coreId, release: '2.0.0-rc.110', now, log: () => {}, warn: () => {} });
    const kv = await recorded(ids); // progress rows at 1000
    await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ids, coreId: 'core-a', now: 2000 });
    for (const id of ids) await guard.writeTransferLinksRow(kv, id, { waiting: 0, renewed: 0, renews: true, at: 2500 });
    let st = await guard.transferLinksState(kv, ids, 2000);
    assert.deepEqual([st.waiting, st.complete, st.done], [0, true, true]);
    // core-b is switched (a restart at 3000): its report of 2500 is the count of its former configuration
    await startAt(S1(), 'core-b', 3000);
    st = await guard.transferLinksState(kv, ids, 2000);
    const b = st.cores.find((c) => c.id === 'core-b');
    assert.deepEqual([b.report, b.missing, b.last.at, b.startedAt], [null, 'before-start', 2500, 3000]);
    assert.deepEqual([st.complete, st.done], [false, false], 'a report from before the last start never reads as 0 waiting');
    // its first pass after the start counts
    await guard.writeTransferLinksRow(kv, 'core-b', { waiting: 0, renewed: 0, renews: true, at: 3600 });
    assert.equal((await guard.transferLinksState(kv, ids, 2000)).done, true);
    // never done: unable to renew (even at 0), a dry run, accounts not processed, a mail kind off, any waiting; off is done
    for (const [extra, done] of [[{ renews: false }, false], [{ dryRun: true }, false], [{ unprocessed: 1 }, false], [{ mailOff: 1, waiting: 1 }, false], [{ waiting: 2 }, false], [{ renews: false, off: true }, true]]) {
      await guard.writeTransferLinksRow(kv, 'core-b', { waiting: 0, renewed: 0, renews: true, ...extra, at: 3700 });
      assert.equal((await guard.transferLinksState(kv, ids, 2000)).done, done, JSON.stringify(extra));
    }
    await guard.writeTransferLinksRow(kv, 'core-b', { waiting: 1, renewed: 0, renews: true, dryRun: true, unprocessed: 2, mailOff: 1, at: 3800 });
    assert.deepEqual(guard.parseTransferLinksRow(kv.rows.get(guard.transferLinksRowKey('core-b'))), { v: 1, waiting: 1, renewed: 0, renews: true, dryRun: true, unprocessed: 2, mailOff: 1, at: 3800 });
    // finished: still to renew while auth.keyRootPrevious is set, released once it is removed (written once)
    await startAt(S1(), 'core-a', 3900);
    await guard.settleKeyRootChange({ kv, config: S1(), keep: 'to', coreIds: ids, coreId: 'core-a', platformRows: { resealable: 0, unopened: [], telemetry: 'none' }, now: 4000 });
    assert.deepEqual(await guard.transferLinksRenewal(kv, S1()), { renewal: 'renew', changedAt: 4000 });
    assert.deepEqual(await guard.transferLinksRenewal(kv, S2()), { renewal: 'released', changedAt: 4000 });
    const rowOf = (id) => guard.parseTransferLinksRow(kv.rows.get(guard.transferLinksRowKey(id)));
    // core-a's last count found nothing waiting: released as is, once
    await guard.writeTransferLinksRow(kv, 'core-a', { waiting: 0, renewed: 0, renews: true, at: 4500 });
    assert.equal((await guard.releaseTransferLinksRow(kv, 'core-a', 5000, 4000)).released, true);
    assert.equal(await guard.releaseTransferLinksRow(kv, 'core-a', 6000, 4000), null, 'written once');
    assert.deepEqual(rowOf('core-a'), { v: 1, waiting: 0, renewed: 0, renews: false, released: true, at: 5000 });
    st = await guard.transferLinksState(kv, ids, 0, 4000);
    assert.deepEqual([st.released, st.done, st.cores.find((c) => c.id === 'core-b').report.waiting], [false, false, 1]);
    // core-b's last count still had a transfer waiting and accounts not processed: carried, never dropped, not done
    const left = await guard.releaseTransferLinksRow(kv, 'core-b', 5000, 4000);
    assert.deepEqual([left.left, left.unprocessed], [1, 2]);
    assert.deepEqual(rowOf('core-b'), { v: 1, waiting: 0, renewed: 0, renews: false, unprocessed: 2, released: true, left: 1, at: 5000 });
    st = await guard.transferLinksState(kv, ids, 0, 4000);
    assert.deepEqual([st.released, st.complete, st.done], [true, true, false], 'released with transfers left waiting is never done');
    await guard.writeTransferLinksRow(kv, 'core-b', { waiting: 0, renewed: 0, renews: false, released: true, at: 5000 });
    st = await guard.transferLinksState(kv, ids, 0, 4000);
    assert.deepEqual([st.released, st.done, st.waiting], [true, true, 0]);
    // a released row counts whatever the core's start: a later restart does not hide it
    await startAt(S2(), 'core-a', 7000);
    assert.equal((await guard.transferLinksState(kv, ids, 0, 4000)).released, true);

    // A second change (R2 -> R3): the released rows of the first one are not counted for it.
    const R3 = 'a-third-key-root-0123456789abcdef012345678';
    const T1 = () => configOf({ 'auth:keyRoot': R3, 'auth:keyRootPrevious': R2, ...pinsOf(R1) });
    const T2 = () => configOf({ 'auth:keyRoot': R3, ...pinsOf(R1) });
    await guard.declareKeyRootChange({ kv, config: T1(), coreIds: ids, coreId: 'core-a', now: 8000 });
    st = await guard.transferLinksState(kv, ids, 8000, 4000);
    assert.deepEqual([st.complete, st.done, st.released], [false, false, false], 'declared: no pass since');
    await startAt(T1(), 'core-a', 8500);
    await startAt(T1(), 'core-b', 8600);
    await guard.writeTransferLinksRow(kv, 'core-a', { waiting: 0, renewed: 0, renews: true, at: 8800 });
    // finished before core-b's first pass under the new root: its released row (5000) is the first change's
    await guard.settleKeyRootChange({ kv, config: T1(), keep: 'to', coreIds: ids, coreId: 'core-a', platformRows: { resealable: 0, unopened: [], telemetry: 'none' }, now: 9000 });
    const changedAt = (await guard.keyRootChangeState(kv, T2(), ids)).changedAt;
    assert.equal(changedAt, 9000);
    st = await guard.transferLinksState(kv, ids, 0, changedAt);
    const b2 = st.cores.find((c) => c.id === 'core-b');
    assert.deepEqual([b2.report, b2.missing, b2.last.at, b2.last.released], [null, 'before-change', 5000, true]);
    assert.deepEqual([st.complete, st.done, st.released], [false, false, false], 'a release of an earlier change never reads as done');
    // core-b without auth.keyRootPrevious: the renewal says released, with the time of the second change; its row is written again
    assert.deepEqual(await guard.transferLinksRenewal(kv, T2()), { renewal: 'released', changedAt: 9000 });
    assert.deepEqual(await guard.releaseTransferLinksRow(kv, 'core-b', 9500, changedAt), { v: 1, waiting: 0, renewed: 0, renews: false, released: true, at: 9500 });
    assert.equal(await guard.releaseTransferLinksRow(kv, 'core-b', 9600, changedAt), null, 'then once');
    st = await guard.transferLinksState(kv, ids, 0, changedAt);
    assert.deepEqual([st.cores.find((c) => c.id === 'core-b').report.at, st.done, st.released], [9500, true, false], 'core-a: 0 waiting, still holding auth.keyRootPrevious');
    await guard.releaseTransferLinksRow(kv, 'core-a', 9700, changedAt);
    st = await guard.transferLinksState(kv, ids, 0, changedAt);
    assert.deepEqual([st.complete, st.done, st.released], [true, true, true]);
  });

  it('[KRC5] pin from the previous root equals a pin made before the change; status says where each dedicated key comes from (root, previous root, independent)', () => {
    const { keyStatus } = changeModules();
    const before = keyStatus.pinSettings(S0(), keyStatus.DEFAULT_PIN_IDS).settings;
    const during = keyStatus.pinSettings(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 }), keyStatus.DEFAULT_PIN_IDS, { fromPrevious: true }).settings;
    assert.deepEqual(during, before);
    assert.throws(() => keyStatus.pinSettings(S0(), keyStatus.DEFAULT_PIN_IDS, { fromPrevious: true }), /auth\.keyRootPrevious is not set/);
    // where the pins come from, on S1: the previous root
    const s1 = keyStatus.describeKeys(S1());
    assert.deepEqual(s1.previousRoot, { set: true, check: c1() });
    for (const id of ['totp', 'transfer-identity', 'erasure-ledger']) {
      const p = s1.purposes.find((x) => x.id === id);
      assert.equal(p.pinnedTo, 'previous-root', id);
      assert.equal(p.pinned, false, id + ': not the key the root in effect derives');
    }
    // pinned from the new root, or independent
    const fromNew = keyStatus.describeKeys(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1, ...pinsOf(R2) }));
    assert.equal(fromNew.purposes.find((x) => x.id === 'totp').pinnedTo, 'root');
    const independent = keyStatus.describeKeys(configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1, ...pinsOf(ADMIN) }));
    assert.equal(independent.purposes.find((x) => x.id === 'totp').pinnedTo, 'independent');
    assert.equal(keyStatus.describeKeys(S0()).previousRoot.set, false);
    // the problems a change sees
    assert.deepEqual(keyStatus.changePinProblems(S1(), R2), []);
    assert.deepEqual(keyStatus.changePinProblems(configOf({ 'auth:keyRoot': R2 }), R2).map((p) => p.problem), ['not-dedicated', 'not-dedicated', 'not-dedicated']);
    assert.deepEqual(keyStatus.changePinProblems(configOf({ 'auth:keyRoot': R2, ...pinsOf(R2) }), R2).map((p) => p.problem), ['pinned-from-new-root', 'pinned-from-new-root', 'pinned-from-new-root']);
    // the root-only purposes that `secrets rekey` moves are said so
    for (const id of ['platform-config-secrets', 'observability']) {
      assert.match(s1.purposes.find((x) => x.id === id).note, /secrets rekey --from-key-root-previous/, id);
    }
    noSecretIn(JSON.stringify(s1) + JSON.stringify(fromNew));
  });

  it('[KRC6] the platform secret rows: a row sealed under R1 opens on S1 (by its key check), not on S2; sealing is always under the root in effect', () => {
    const { secrets } = changeModules();
    const reader = (cfg) => ({ get: cfg.get, getLocal: cfg.get });
    const r1 = secrets.keyMaterial('platform', R1);
    const sealed = secrets.seal('platform', 'single', 'services.x', { token: 'v-1' }, 5, r1);
    const onS1 = secrets.openingKeys('platform', reader(S1()));
    assert.deepEqual(onS1.map((m) => m.check), [secrets.keyMaterial('platform', R2).check, r1.check], 'the root in effect first, then the previous root');
    const opened = secrets.openWithAny('platform', 'single', 'services.x', sealed, 5, onS1);
    assert.deepEqual(opened.value, { token: 'v-1' });
    assert.equal(opened.material.check, r1.check);
    assert.equal(secrets.materialFor(onS1, sealed.kc).check, r1.check);
    assert.equal(secrets.openWithAny('platform', 'single', 'services.x', sealed, 5, secrets.openingKeys('platform', reader(S2()))).refused, 'secret-key');
    // sealed under the new root, whatever the previous one
    assert.equal(secrets.sealingKey('platform', reader(S1())).material.check, secrets.keyMaterial('platform', R2).check);
    // the rows of a core never take the previous root
    assert.deepEqual(secrets.openingKeys('core', reader(S1({ 'core:secretsKey': 'k'.repeat(40) }))).length, 1);
    // core.secretsKey must differ from the previous root too
    assert.match(secrets.describeCoreSecretsKey(reader(S1({ 'core:secretsKey': R1 }))).problems.join('\n'), /core\.secretsKey must differ from auth\.keyRootPrevious/);
  });

  it('[KRC7] the boot cache: a file signed under R1 is used on S1 (to be signed again), refused on S2', () => {
    const { bootCache, keyRoot } = changeModules();
    const os = require('node:os');
    const crypto = require('node:crypto');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'krc7-')), 'cache.json');
    const body = { v: bootCache.CACHE_VERSION, coreId: 'single', release: 'test', rev: 3, writtenAt: 1, platform: {}, core: {} };
    const mac = crypto.createHmac('sha256', keyRoot.deriveFromRoot(R1, bootCache.BOOT_CACHE_KEY_PURPOSE + ':single')).update(bootCache.canonical(body)).digest('hex');
    fs.writeFileSync(file, JSON.stringify({ ...body, mac }), { mode: 0o600 });
    const reader = (cfg) => ({ get: cfg.get, getLocal: cfg.get });
    try {
      assert.equal(bootCache.readCacheFile(reader(S0()), file).signedUnderPrevious, undefined, 'under the root in effect');
      const onS1 = bootCache.readCacheFile(reader(S1()), file);
      assert.equal(onS1.content.rev, 3);
      assert.equal(onS1.signedUnderPrevious, true);
      const onS2 = bootCache.readCacheFile(reader(S2()), file);
      assert.match(onS2.problem, /its mac does not match .*auth\.keyRootPrevious/);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('[KRCO] the telemetry headers: both forms sealed under R1 open on S1, not on S2; once sealed again, on S2', async () => {
    const { otlp } = changeModules();
    const k1 = otlp.headersKey(R1);
    for (const stored of [otlp.sealHeaders(k1, { 'x-api-key': 'h-1' }, 'https://otlp.example.com'), otlp.sealHeadersV1(k1, { 'x-api-key': 'h-1' })]) {
      const onS1 = otlp.openHeadersWithAny(otlp.headersKeys(S1()), stored);
      assert.equal(onS1.opened.headers['x-api-key'], 'h-1');
      assert.ok(onS1.key.equals(k1), 'opened with the previous root\'s key');
      assert.equal(otlp.openHeadersWithAny(otlp.headersKeys(S2()), stored), null);
      const rows = new Map([['otlp-headers', stored]]);
      const db = { getObservabilityValue: async (k) => rows.get(k) ?? null, setObservabilityValue: async (k, v) => { rows.set(k, v); } };
      assert.equal(await otlp.resealOtlpHeadersRow(db, R1, R2), 'resealed');
      assert.equal(otlp.openHeadersWithAny(otlp.headersKeys(S2()), rows.get('otlp-headers')).opened.headers['x-api-key'], 'h-1');
    }
    // a setting that cannot be read gives no key, never a throw
    assert.deepEqual(otlp.headersKeys(configOf({ 'auth:keyRoot': 42, 'auth:keyRootPrevious': 7 })), []);
  });

  it('[KRCS] the key-root setup check: a declared change (which root this core runs under), a previous root the platform does not record', () => {
    const { guard } = changeModules();
    const run = (keyRootDetail) => setupChecks({ config: S1(), certificates: [], pendingMigrations: 0, keyRootRow: 'match', keyRootDetail, now: Date.now() })
      .find((c) => c.id === 'key-root');
    const change = { from: c1(), to: c2(), startedAt: 1, by: 'core-a' };
    const declared = run({ change, runsUnder: 'to', previous: 'recorded' });
    assert.equal(declared.status, 'warn');
    assert.match(declared.detail, /A change of the key root is declared: this core runs under the new root\. Finish it with `node bin\/keys\.js change-root finish`/);
    assert.match(run({ change, runsUnder: 'from' }).detail, /this core runs under the previous root/);
    const stray = run({ previous: 'not-recorded' });
    assert.equal(stray.status, 'warn');
    assert.match(stray.detail, /auth\.keyRootPrevious is not a key root this platform records/);
    assert.equal(run(null).status, 'ok');
    noSecretIn(JSON.stringify([declared, stray]));
    assert.ok(guard.KEY_ROOT_CHANGED_FROM_THIS_ROOT.includes('change-root finish'));
  });

  it('[KRCR] a step whose write is applied and whose read back fails: answered (readBack false, why), never thrown, the row changed', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a']);
    const read = kv.getPlatformKv;
    const replace = kv.replacePlatformKvIfValue;
    let after = null;
    kv.getPlatformKv = async (key) => {
      if (after === 'throw') throw new Error('leader changed');
      if (after === 'garbage' && key === KEY_ROOT_CHECK_ROW) return 'not json';
      return await read(key);
    };
    const failingAfterWrite = (mode) => async (...args) => {
      const ok = await replace(...args);
      after = mode;
      return ok;
    };
    kv.replacePlatformKvIfValue = failingAfterWrite('throw');
    const begun = await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });
    assert.equal(begun.readBack, false);
    assert.match(begun.readBackProblem, /the read failed \(leader changed\)/);
    assert.deepEqual(begun.change, { from: c1(), to: c2(), startedAt: begun.change.startedAt, by: 'core-a' });
    after = null;
    assert.deepEqual(JSON.parse(kv.rows.get(KEY_ROOT_CHECK_ROW)).checks, [c1(), c2()], 'the change is declared');
    await boot(kv, S1(), 'core-a');
    kv.replacePlatformKvIfValue = failingAfterWrite('garbage');
    const finished = await guard.settleKeyRootChange({ kv, config: S1(), keep: 'to', coreIds: ['core-a'], coreId: 'core-a', platformRows: { resealable: 0, unopened: [], telemetry: 'none' } });
    assert.deepEqual([finished.readBack, finished.readBackProblem, finished.rowsChecked], [false, 'the platform store returned no readable row', true]);
    after = null;
    assert.deepEqual(JSON.parse(kv.rows.get(KEY_ROOT_CHECK_ROW)).checks, [c2()], 'the change is finished');
    // a lost compare-and-set is still a refusal, nothing written
    kv.replacePlatformKvIfValue = async () => false;
    await boot(kv, S2(), 'core-a');
    const T = configOf({ 'auth:keyRoot': 'a-third-root-for-the-read-back-0123456789', 'auth:keyRootPrevious': R2, ...pinsOf(R1) });
    assert.match((await refusal(guard.declareKeyRootChange({ kv, config: T, coreIds: ['core-a'], coreId: 'core-a' }))).message, /the row moved meanwhile/);
    // a step read back: readBack true
    kv.replacePlatformKvIfValue = replace;
    assert.equal((await guard.declareKeyRootChange({ kv, config: T, coreIds: ['core-a'], coreId: 'core-a' })).readBack, true);
  });

  it('[KRCX] abort --force without the new root\'s value: only while no core at all reports the new root; the platform rows not checked', async () => {
    const { guard } = changeModules();
    const kv = await recorded(['core-a', 'core-b']);
    await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a', 'core-b'], coreId: 'core-a' });
    const declared = kv.rows.get(KEY_ROOT_CHECK_ROW);
    const lost = configOf({ 'auth:keyRoot': R1, ...pinsOf(R1) });
    const abort = (opts = {}) => guard.settleKeyRootChange({ kv, config: lost, keep: 'from', coreIds: ['core-a', 'core-b'], coreId: 'core-a', platformRows: null, ...opts });
    const refusedWith = async (opts, re) => {
      const err = await refusal(abort(opts));
      assert.equal(err.name, guard.KEY_ROOT_CHANGE_ERROR_NAME);
      assert.match(err.message, re);
      noSecretIn(err.message);
      assert.equal(kv.rows.get(KEY_ROOT_CHECK_ROW), declared, 'nothing written');
    };
    await refusedWith({}, /auth\.keyRootPrevious is not the new root here: .*--force/);
    // a core under the new root, listed, ignored, or a former core: refused
    await boot(kv, S1(), 'core-b');
    await refusedWith({ force: true }, /refused while a core reports the new root \(core-b\)/);
    await refusedWith({ force: true, ignoreCores: ['core-b'] }, /refused while a core reports the new root \(core-b\)/);
    await boot(kv, S0(), 'core-b');
    await boot(kv, S1(), 'core-gone');
    await refusedWith({ force: true }, /refused while a core reports the new root \(core-gone\)/);
    await boot(kv, S0(), 'core-gone');
    // finish never goes blind
    const finishLost = await refusal(guard.settleKeyRootChange({ kv, config: S2(), keep: 'to', coreIds: ['core-a', 'core-b'], coreId: 'core-a', force: true, platformRows: null }));
    assert.match(finishLost.message, /auth\.keyRootPrevious is not the previous root here/);
    // every core under the previous root: the forced abort passes, whatever the rows (not checked)
    const res = await abort({ force: true, platformRows: { resealable: 3, unopened: ['x'], telemetry: 'resealed' }, now: 9000 });
    assert.equal(res.rowsChecked, false);
    assert.deepEqual(JSON.parse(kv.rows.get(KEY_ROOT_CHECK_ROW)), { v: 1, checks: [c1()], writtenAt: 9000, coreId: 'core-a' });
    // with the new root's value, an abort checks the rows as before
    const kv2 = await recorded(['core-a']);
    await guard.declareKeyRootChange({ kv: kv2, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });
    const checked = await guard.settleKeyRootChange({ kv: kv2, config: S1back(), keep: 'from', coreIds: ['core-a'], coreId: 'core-a', force: true, platformRows: { resealable: 0, unopened: [], telemetry: 'none' } });
    assert.equal(checked.rowsChecked, true);
  });

  it('[KRCW] once the platform row no longer records auth.keyRootPrevious, the platform rows, the telemetry headers and the boot cache are not read under it (the transfer links still read it)', async () => {
    const { guard, keyRoot, secrets, otlp, bootCache } = changeModules();
    const os = require('node:os');
    const crypto = require('node:crypto');
    const reader = (cfg) => ({ get: cfg.get, getLocal: cfg.get });
    const sealed = secrets.seal('platform', 'single', 'services.x', { token: 'v-1' }, 5, secrets.keyMaterial('platform', R1));
    const headers = otlp.sealHeaders(otlp.headersKey(R1), { 'x-api-key': 'h-1' }, 'https://otlp.example.com');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'krcw-')), 'cache.json');
    const body = { v: bootCache.CACHE_VERSION, coreId: 'single', release: 'test', rev: 3, writtenAt: 1, platform: {}, core: {} };
    const mac = crypto.createHmac('sha256', keyRoot.deriveFromRoot(R1, bootCache.BOOT_CACHE_KEY_PURPOSE + ':single')).update(bootCache.canonical(body)).digest('hex');
    fs.writeFileSync(file, JSON.stringify({ ...body, mac }), { mode: 0o600 });
    const underR1 = () => ({
      row: secrets.openWithAny('platform', 'single', 'services.x', sealed, 5, secrets.openingKeys('platform', reader(S1()))).value?.token ?? null,
      headers: otlp.openHeadersWithAny(otlp.headersKeys(S1()), headers)?.opened.headers['x-api-key'] ?? null,
      cache: bootCache.readCacheFile(reader(S1()), file).signedUnderPrevious === true
    });
    const opened = { row: 'v-1', headers: 'h-1', cache: true };
    const closed = { row: null, headers: null, cache: false };
    try {
      // before any read of the row in this process (the boot cache is read before the store): the setting as is
      assert.equal(process.env[keyRoot.KEY_ROOT_RECORDED_ENV], undefined);
      assert.deepEqual(underR1(), opened);
      // during the change: both roots recorded
      const kv = changeKv();
      for (const id of ['core-a']) await boot(kv, S0(), id);
      await guard.declareKeyRootChange({ kv, config: S1(), coreIds: ['core-a'], coreId: 'core-a' });
      await verifyKeyRoot(kv, S1());
      assert.equal(process.env[keyRoot.KEY_ROOT_RECORDED_ENV], c1() + ',' + c2());
      assert.deepEqual(underR1(), opened);
      // after finish: the row records the new root only
      await boot(kv, S1(), 'core-a');
      await guard.settleKeyRootChange({ kv, config: S1(), keep: 'to', coreIds: ['core-a'], coreId: 'core-a', platformRows: { resealable: 0, unopened: [], telemetry: 'none' } });
      forgetRecorded();
      await guard.noteKeyRootRow(kv);
      assert.equal(process.env[keyRoot.KEY_ROOT_RECORDED_ENV], c2());
      assert.deepEqual(underR1(), closed);
      assert.equal(secrets.openWithAny('platform', 'single', 'services.x', sealed, 5, secrets.openingKeys('platform', reader(S1()))).refused, 'secret-key');
      assert.match(bootCache.readCacheFile(reader(S1()), file).problem, /its mac does not match/);
      // the transfer links read the setting itself: still there
      assert.deepEqual(keyRoot.readKeyRootPrevious(S1()), { ikm: R1 });
      assert.deepEqual(keyRoot.readKeyRootPreviousForPlatformRows(S1()), null);
      // the root in effect is unaffected
      assert.equal(secrets.openingKeys('platform', reader(S1())).length, 1);
      // a store that does not answer, or no row: nothing noted, the last view stays
      await guard.noteKeyRootRow({ getPlatformKv: async () => { throw new Error('store down'); } });
      await guard.noteKeyRootRow({ getPlatformKv: async () => null });
      assert.equal(process.env[keyRoot.KEY_ROOT_RECORDED_ENV], c2());
      // an abort direction: R2 as previous while the row records R1 only is not read either
      keyRoot.noteRecordedKeyRoots([c1()]);
      assert.equal(keyRoot.readKeyRootPreviousForPlatformRows(S1back()), null);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
