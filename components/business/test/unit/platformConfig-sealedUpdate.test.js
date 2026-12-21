/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSECL] a change of part of a secret row (`updateSealedEntry`): read, opened
 * with this core's key, changed, checked, sealed again and written by
 * compare-and-set on the row read.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');
const coreRows = require('business/src/platformConfig/coreRows.ts');
const secrets = require('business/src/platformConfig/secrets.ts');
const { updateSealedEntry, SealedRowUnreadableError, SealedCrossCheckError } = require('business/src/platformConfig/sealedUpdate.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };
const CORE_ID = 'psecl-core';
const BY = Object.freeze({ kind: 'cli', coreId: CORE_ID });
const ROOT = 'psecl-key-root-' + 'r'.repeat(40);
const CORE_KEY = 'psecl-core-secrets-key-' + 'k'.repeat(40);
const CANARY = 'PSECL-canary-Hq3v-' + 'w'.repeat(12);

function memoryKv () {
  const rows = new Map();
  const likeRe = (prefix) => new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.').replace(/%/g, '.*'));
  const kv = {
    rows,
    /** Called once before the next compare-and-set (a concurrent writer). */
    beforeReplace: null,
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (kv.beforeReplace != null) { const fn = kv.beforeReplace; kv.beforeReplace = null; await fn(); }
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { const re = likeRe(prefix); return [...rows].filter(([k]) => re.test(k)).map(([key, value]) => ({ key, value })); },
    async getObservabilityValue (k) { return rows.has('observability/' + k) ? rows.get('observability/' + k) : null; },
    async setObservabilityValue (k, v) { rows.set('observability/' + k, v); },
    dump () { return [...rows].map(([k, v]) => k + '=' + v).join('\n'); }
  };
  return kv;
}

const SECRET = Object.freeze({ sensitive: true, stepUp: true, ownerOnly: true });
const PROVIDERS = {
  type: 'object',
  maxProperties: 4,
  additionalProperties: { type: 'object', additionalProperties: false, required: ['issuer', 'secret'], properties: { issuer: { type: 'string', maxLength: 100 }, secret: { type: 'string', maxLength: 200 } } }
};
const PLATFORM = Object.freeze({
  'psecl.keys': { schema: PROVIDERS, appliesAt: 'live', capability: 'config', ...SECRET, replaces: true, secret: true },
  'psecl.more': { schema: PROVIDERS, appliesAt: 'restart', capability: 'config', ...SECRET, replaces: true, secret: true }
});
const CORE = Object.freeze({
  'psecl.host': { schema: { type: 'string', maxLength: 100 }, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'coreConfig' },
  'psecl.providers': {
    schema: PROVIDERS,
    appliesAt: 'restart',
    capability: 'coreConfig',
    ...SECRET,
    replaces: true,
    secret: { boundTo: ['psecl.host'] },
    crossCheck: (config) => config.get('psecl:providers:refused') != null ? ['a provider named refused is refused by this core'] : []
  }
});

describe('[PSECL] updateSealedEntry', function () {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psecl-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\n');
    pc.setSchemaForTests({ ...PLATFORM });
    pc.setCoreSchemaForTests({ ...CORE });
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    pc.setSchemaForTests(null);
    pc.setCoreSchemaForTests(null);
    pc.setLoadedStateForTests(null);
  });

  function boilerConfig (local = {}, { root = ROOT, coreKey = CORE_KEY } = {}) {
    const merged = { core: { id: CORE_ID, secretsKey: coreKey }, auth: { keyRoot: root, adminAccessKey: 'psecl-admin-' + 'a'.repeat(40) }, ...local };
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(merged));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  it('[PSECL1] round trip, both families: a part changed, the rest kept; the history holds fingerprints; the row opens at load', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psecl: { host: 'h' } });
    const first = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (cur) => {
      assert.equal(cur, undefined, 'no row yet');
      return { a: { issuer: 'https://a', secret: 'a-' + CANARY } };
    }, BY);
    assert.equal(first.before, null);
    assert.equal(pc.isSealed(first.after.value), true);
    assert.equal(first.after.updatedAt, first.after.value.at);
    const second = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (cur) => {
      cur.b = { issuer: 'https://b', secret: 'b-' + CANARY };
      return cur;
    }, BY);
    assert.deepEqual(second.opened, { a: { issuer: 'https://a', secret: 'a-' + CANARY }, b: { issuer: 'https://b', secret: 'b-' + CANARY } });
    assert.deepEqual(second.previous, { a: { issuer: 'https://a', secret: 'a-' + CANARY } });
    assert.equal(second.rev, await pc.currentRev(db));
    const own = await updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', config, () => ({ x: { issuer: 'https://x', secret: 'x-' + CANARY } }), BY);
    assert.equal(pc.isSealed(own.after.value), true);
    assert.ok(own.after.value.dest != null, 'bound: sealed for the destination');
    await pc.loadScope(config, db, CORE_ID);
    assert.deepEqual(config.get('psecl:keys:b'), { issuer: 'https://b', secret: 'b-' + CANARY });
    assert.deepEqual(config.get('psecl:providers:x'), { issuer: 'https://x', secret: 'x-' + CANARY });
    const history = await pc.listHistory(db);
    assert.deepEqual(Object.keys(history[0].changes[0].after).sort(), ['fingerprint', 'set']);
    assert.equal((await coreRows.listCoreHistory(db, CORE_ID)).length, 1);
    assert.ok(!db.dump().includes(CANARY), 'no clear value in the store');
  });

  it('[PSECL2] a row sealed under another key is refused and left as it is', async () => {
    const db = memoryKv();
    const other = boilerConfig({}, { root: 'psecl-another-root-' + 'q'.repeat(40) });
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', other, () => ({ a: { issuer: 'https://a', secret: CANARY } }), BY);
    const raw = db.rows.get(pc.ROW_PREFIX + 'psecl.keys');
    const config = boilerConfig();
    let called = false;
    await assert.rejects(updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, () => { called = true; return {}; }, BY), (err) => {
      assert.ok(err instanceof SealedRowUnreadableError);
      assert.equal(err.refused, 'secret-key');
      assert.ok(!err.message.includes(CANARY));
      return true;
    });
    assert.equal(called, false, 'the change is never asked');
    assert.equal(db.rows.get(pc.ROW_PREFIX + 'psecl.keys'), raw, 'left as it is');
    // A damaged envelope: secret-damaged.
    const row = JSON.parse(raw);
    row.value.kc = secrets.openingKey('platform', config).check;
    db.rows.set(pc.ROW_PREFIX + 'psecl.keys', JSON.stringify(row));
    await assert.rejects(updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => c, BY), (err) => err.refused === 'secret-damaged');
    // Opened with the former key given (a re-key), sealed with this core's.
    db.rows.set(pc.ROW_PREFIX + 'psecl.keys', raw);
    const rekeyed = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => c, BY,
      { openWith: [secrets.openingKey('platform', config), secrets.keyMaterial('platform', 'psecl-another-root-' + 'q'.repeat(40))], checks: false, keepDestination: true });
    assert.equal(rekeyed.after.value.kc, secrets.openingKey('platform', config).check);
    assert.equal(rekeyed.after.value.fp === JSON.parse(raw).value.fp, false, 'a fingerprint changes with the sealing key');
  });

  it('[KRSU1] during a change of the key root, with the default keys: a row sealed under the previous root opens and is sealed again under the root in effect; once the row no longer records that root, secret-key and nothing written', async () => {
    const keyRoot = require('business/src/keys/keyRoot.ts');
    const R1 = 'krsu-the-former-key-root-' + 'p'.repeat(30);
    const admin = 'psecl-admin-' + 'a'.repeat(40);
    const db = memoryKv();
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', boilerConfig({}, { root: R1 }), () => ({ a: { issuer: 'https://a', secret: 'a-' + CANARY } }), BY);
    const raw = db.rows.get(pc.ROW_PREFIX + 'psecl.keys');
    const r1 = secrets.keyMaterial('platform', R1).check;
    const r2 = secrets.keyMaterial('platform', ROOT).check;
    assert.equal(JSON.parse(raw).value.kc, r1);
    const s1 = boilerConfig({ auth: { keyRoot: ROOT, keyRootPrevious: R1, adminAccessKey: admin } });
    keyRoot.forgetRecordedKeyRootsForTests();
    try {
      // The row records both roots: opened under R1 (by its key check), sealed under the root in effect.
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(R1), keyRoot.keyRootCheck(ROOT)]);
      const done = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', s1, (cur) => ({ ...cur, b: { issuer: 'https://b', secret: 'b-' + CANARY } }), BY);
      assert.deepEqual(done.previous, { a: { issuer: 'https://a', secret: 'a-' + CANARY } });
      assert.equal(done.after.value.kc, r2, 'sealed under the root in effect, never under the previous one');
      assert.notEqual(done.after.value.fp, JSON.parse(raw).value.fp);
      // It opens with the root in effect alone.
      const alone = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', boilerConfig(), (cur) => cur, BY);
      assert.deepEqual(Object.keys(alone.previous).sort(), ['a', 'b']);
      // The change finished (the row records the root in effect only): a row still under R1 is refused, left as it is.
      db.rows.set(pc.ROW_PREFIX + 'psecl.keys', raw);
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(ROOT)]);
      await assert.rejects(updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', s1, (c) => c, BY), (err) => err instanceof SealedRowUnreadableError && err.refused === 'secret-key');
      assert.equal(db.rows.get(pc.ROW_PREFIX + 'psecl.keys'), raw);
      assert.ok(!db.dump().includes(CANARY), 'no clear value in the store');
    } finally {
      keyRoot.forgetRecordedKeyRootsForTests();
    }
  });

  it('[KROH1] during a change of the key root, a row sealed under the previous root: applied here, and this core\'s equal file line is judged equal (local overrides, files report), a different one is not', async () => {
    const keyRoot = require('business/src/keys/keyRoot.ts');
    const { filesReport } = require('business/src/platformConfig/filesReport.ts');
    const R1 = 'kroh-the-former-key-root-' + 'p'.repeat(30);
    const admin = 'psecl-admin-' + 'a'.repeat(40);
    const value = { a: { issuer: 'https://a', secret: 'a-' + CANARY } };
    const db = memoryKv();
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', boilerConfig({}, { root: R1 }), () => value, BY);
    const entry = await pc.getEntry(db, 'psecl.keys');
    assert.equal(entry.value.kc, secrets.keyMaterial('platform', R1).check);
    const s1 = (local) => ({ auth: { keyRoot: ROOT, keyRootPrevious: R1, adminAccessKey: admin }, ...(local === undefined ? {} : { psecl: { keys: local } }) });
    keyRoot.forgetRecordedKeyRootsForTests();
    try {
      keyRoot.noteRecordedKeyRoots([keyRoot.keyRootCheck(R1), keyRoot.keyRootCheck(ROOT)]);
      // The same value in this core's files: no override; another value: listed, by fingerprint.
      let config = boilerConfig(s1(value));
      assert.equal((await pc.notAppliedRows(config, db)).get('psecl.keys'), undefined, 'opened under the previous root, applied');
      assert.deepEqual(await pc.localOverrides(config, db), []);
      config = boilerConfig(s1({ b: { issuer: 'https://b', secret: 'b-' + CANARY } }));
      const overrides = await pc.localOverrides(config, db);
      assert.deepEqual(overrides.map((o) => [o.key, o.local.set, /^[0-9a-f]{8}$/.test(o.local.fingerprint)]), [['psecl.keys', true, true]]);
      // The files report compares by fingerprint under the key that sealed the row.
      const reader = (values) => ({ get: (p) => values[p], getLocal: (p) => values[p] });
      const report = (local) => filesReport({
        scopes: [{ name: 'memory', tree: {} }, { name: 'platform-store', tree: {} }, { name: 'base', tree: { psecl: { keys: local } } }, { name: 'default-file', tree: { psecl: {} } }],
        rows: new Map([['psecl.keys', entry]]),
        config: reader({ 'auth:keyRoot': ROOT, 'auth:keyRootPrevious': R1, 'core:id': CORE_ID, 'psecl:keys': local })
      }).find((l) => l.key === 'psecl.keys');
      const equal = report(value);
      assert.equal(equal.status, 'removable', JSON.stringify(equal));
      assert.match(equal.reason, /equal to the sealed platform store row \(compared by fingerprint\)/);
      assert.equal(report({ c: { issuer: 'https://c', secret: 'c' } }).status, 'movable');
      // The view of the files' value beside the row (API, command line): under the key that sealed the row, the row's fingerprint.
      const s1Reader = reader({ 'auth:keyRoot': ROOT, 'auth:keyRootPrevious': R1, 'core:id': CORE_ID });
      assert.equal(secrets.localSecretView('platform', s1Reader, 'psecl.keys', value, entry.value.kc).fingerprint, entry.value.fp);
      assert.notEqual(secrets.localSecretView('platform', s1Reader, 'psecl.keys', value).fingerprint, entry.value.fp, 'under the root in effect');
      assert.notEqual(secrets.localSecretView('platform', s1Reader, 'psecl.keys', { c: { issuer: 'https://c', secret: 'c' } }, entry.value.kc).fingerprint, entry.value.fp);
    } finally {
      keyRoot.forgetRecordedKeyRootsForTests();
    }
  });

  it('[PSECL3] a concurrent write between the read and the write: the change is made again on the new row', async () => {
    const db = memoryKv();
    const config = boilerConfig();
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, () => ({ a: { issuer: 'https://a', secret: 'a' } }), BY);
    let calls = 0;
    db.beforeReplace = () => updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => ({ ...c, other: { issuer: 'https://o', secret: 'o' } }), BY);
    const done = await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => { calls++; return { ...c, mine: { issuer: 'https://m', secret: 'm' } }; }, BY);
    assert.equal(calls, 2, 'asked again on the row that moved');
    assert.deepEqual(Object.keys(done.opened).sort(), ['a', 'mine', 'other']);
    // With ifRev: refused instead.
    const rev = await pc.currentRev(db);
    db.beforeReplace = () => updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => ({ ...c, late: { issuer: 'https://l', secret: 'l' } }), BY);
    await assert.rejects(updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => c, BY, { ifRev: rev }), (err) => err instanceof pc.RevisionMovedError);
    await assert.rejects(updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', config, (c) => c, BY, { ifRev: rev }), (err) => err instanceof pc.RevisionMovedError, 'a revision that moved');
  });

  it('[PSECL4] mutate answering undefined removes the row; a refused result writes nothing; no message carries the canary', async () => {
    const db = memoryKv();
    const config = boilerConfig({ psecl: { host: 'h' } });
    await updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', config, () => ({ x: { issuer: 'https://x', secret: CANARY } }), BY);
    const raw = db.rows.get(pc.CORE_ROW_PREFIX + CORE_ID + '/psecl.providers');
    const messages = [];
    for (const [mutate, type] of [
      [(c) => ({ ...c, y: { issuer: CANARY, secret: CANARY, extra: CANARY } }), pc.InvalidValueError],
      [(c) => ({ ...c, refused: { issuer: 'https://r', secret: CANARY } }), SealedCrossCheckError]
    ]) {
      await assert.rejects(updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', config, mutate, BY), (err) => {
        assert.ok(err instanceof type, err.name);
        messages.push(err.message + ' ' + JSON.stringify(err.problems ?? []));
        return true;
      });
    }
    assert.equal(db.rows.get(pc.CORE_ROW_PREFIX + CORE_ID + '/psecl.providers'), raw, 'nothing written');
    await assert.rejects(updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', boilerConfig({ psecl: { host: 'h' } }, { coreKey: 'short' }), (c) => c, BY),
      (err) => err instanceof SealedRowUnreadableError, 'no key to open with');
    const removed = await updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', config, () => undefined, BY);
    assert.equal(removed.after, null);
    assert.equal(db.rows.has(pc.CORE_ROW_PREFIX + CORE_ID + '/psecl.providers'), false);
    const nothing = await updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', config, () => undefined, BY);
    assert.deepEqual([nothing.before, nothing.after, nothing.revBumped], [null, null, false]);
    // No key to seal with.
    await assert.rejects(updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', boilerConfig({ psecl: { host: 'h' } }, { coreKey: 'short' }), () => ({ x: { issuer: 'i', secret: 's' } }), BY),
      (err) => err instanceof secrets.SecretKeyError && err.problem.id === 'core-secrets-key-missing');
    assert.ok(!messages.join('\n').includes(CANARY), messages.join('\n'));
  });

  it('[PSECL5] a re-key asks no restart (same value) but is in the history; a failing write stops the run and answers what was sealed again; a damaged row under the current key is listed, not counted current', async () => {
    const { rekeyPlatformSecretRows, rekeyCoreSecretRows } = require('business/src/platformConfig/rekey.ts');
    const OLD_ROOT = 'psecl-former-root-' + 'f'.repeat(40);
    const OLD_CORE = 'psecl-former-core-key-' + 'g'.repeat(40);
    const db = memoryKv();
    const former = boilerConfig({ psecl: { host: 'h' } }, { root: OLD_ROOT, coreKey: OLD_CORE });
    const provider = (id) => ({ [id]: { issuer: 'https://' + id, secret: id + '-' + CANARY } });
    await updateSealedEntry(db, 'core', CORE_ID, 'psecl.providers', former, () => provider('x'), BY);
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.keys', former, () => provider('a'), BY);
    await updateSealedEntry(db, 'platform', CORE_ID, 'psecl.more', former, () => provider('m'), BY);
    const coreRestart = db.rows.get(pc.CORE_RESTART_REV_PREFIX + CORE_ID);
    const platformRestart = db.rows.get(pc.RESTART_REV_KEY);
    assert.ok(coreRestart != null && platformRestart != null, 'the writes of keys read at boot asked a restart');
    const config = boilerConfig({ psecl: { host: 'h' } });
    const core = await rekeyCoreSecretRows(db, config, CORE_ID, OLD_CORE, { by: BY });
    assert.deepEqual([core.resealed, core.failed], [1, []]);
    assert.equal(db.rows.get(pc.CORE_RESTART_REV_PREFIX + CORE_ID), coreRestart, 'no restart asked by a re-key');
    assert.equal((await coreRows.listCoreHistory(db, CORE_ID)).length, 2, 'the re-key is in the history');
    // A store failure on the second row: the first is sealed again and answered, the run stops there.
    const original = db.replacePlatformKvIfValue;
    db.replacePlatformKvIfValue = async (k, ...rest) => {
      if (k === pc.ROW_PREFIX + 'psecl.more') throw new Error('psecl5 store failure');
      return await original(k, ...rest);
    };
    let stopped;
    try {
      stopped = await rekeyPlatformSecretRows(db, config, OLD_ROOT, { by: BY });
    } finally {
      db.replacePlatformKvIfValue = original;
    }
    assert.deepEqual(stopped.changes.map((c) => c.key), ['psecl.keys']);
    assert.deepEqual(stopped.failed, [{ key: 'psecl.more', error: 'Error' }]);
    assert.equal(stopped.failure.message, 'psecl5 store failure');
    assert.equal(stopped.telemetry, 'not-tried');
    assert.equal(db.rows.get(pc.RESTART_REV_KEY), platformRestart, 'no restart asked by a re-key');
    // Run again: the rest.
    const rest = await rekeyPlatformSecretRows(db, config, OLD_ROOT, { by: BY });
    assert.deepEqual([rest.resealed, rest.alreadyCurrent, rest.unopened, rest.failed, rest.telemetry], [1, 1, [], [], 'none']);
    assert.equal(db.rows.get(pc.RESTART_REV_KEY), platformRestart);
    // A row under the current key whose time was changed in the store does not open: listed, not counted current.
    const row = JSON.parse(db.rows.get(pc.ROW_PREFIX + 'psecl.keys'));
    row.updatedAt += 1;
    db.rows.set(pc.ROW_PREFIX + 'psecl.keys', JSON.stringify(row));
    const damaged = await rekeyPlatformSecretRows(db, config, OLD_ROOT, { by: BY });
    assert.deepEqual([damaged.unopened, damaged.alreadyCurrent], [['psecl.keys'], 1]);
    assert.ok(!JSON.stringify([core, stopped.changes, stopped.failed, rest, damaged]).includes(CANARY));
  });
});
