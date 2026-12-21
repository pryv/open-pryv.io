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
 * the key-root check, and the release from which `auth.keyRoot` is
 * mandatory. This release cannot declare a change of the key root: a
 * configuration holding a new root and the previous one is still refused.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  readKeyRootPrevious, describeKeyRoot, keyRootCheck, KEY_ROOT_MANDATORY_FROM, KEY_ROOT_UNSET_WARNING,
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

describe('[KRC] the previous key root and the progress rows', () => {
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

  it('[KRC3a] this release cannot declare a change: the new root with the recorded root as previous is refused (start and tools) with the way back; an unrecorded previous root only warns', async () => {
    const kv = memoryKv();
    await boot(kv, configOf({ 'auth:keyRoot': R1 }), 'core-a');
    const s1 = configOf({ 'auth:keyRoot': R2, 'auth:keyRootPrevious': R1 });
    assert.deepEqual(await verifyKeyRoot(kv, s1), { state: 'mismatch', source: 'keyRoot', check: keyRootCheck(R2), previous: 'recorded' });
    const atStart = await refusal(boot(kv, s1, 'core-b'));
    assert.equal(atStart.name, KEY_ROOT_MISMATCH_ERROR_NAME);
    assert.ok(atStart.message.includes(KEY_ROOT_CHANGE_NOT_DECLARED), atStart.message);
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

  it('[KRM1] auth.keyRoot becomes mandatory from a named release: the warning, the setup check and default-config.yml name it', () => {
    assert.match(KEY_ROOT_MANDATORY_FROM, /^2\.0\.0(-rc\.\d+)?$/);
    assert.ok(KEY_ROOT_UNSET_WARNING.includes('From ' + KEY_ROOT_MANDATORY_FROM + ' a core without auth.keyRoot does not start.'));
    assert.deepEqual(describeKeyRoot(configOf({ 'auth:adminAccessKey': ADMIN })).warnings, [KEY_ROOT_UNSET_WARNING]);
    const check = setupChecks({ config: configOf({ 'auth:adminAccessKey': ADMIN }), certificates: [], pendingMigrations: 0, now: Date.now() })
      .find((c) => c.id === 'key-root');
    assert.equal(check.status, 'warn');
    assert.ok(check.detail.includes(KEY_ROOT_MANDATORY_FROM), check.detail);
    const defaults = fs.readFileSync(path.resolve(__dirname, '../../../../config/default-config.yml'), 'utf8');
    assert.ok(defaults.includes('from ' + KEY_ROOT_MANDATORY_FROM + ' a core'), 'default-config.yml names the release');
    // no refusal yet
    assert.deepEqual(describeKeyRoot(configOf({ 'auth:adminAccessKey': ADMIN }), { production: true }).problems, []);
  });
});
