/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCD] the data policy the platform store may hold (what a deletion keeps,
 * uploads, webhooks, the account policy, what an erasure leaves behind): who
 * may write each key and when it applies, the values the schemas take, the
 * checks of the areas at a write and at each load, and the keys that stay in
 * the files because a row could weaken the record of the administrators' own
 * acts or the proof of erasures.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');
const { SCHEMA } = pc;

const BY = Object.freeze({ kind: 'cli', coreId: 'other-core' });

function memoryKv () {
  const rows = new Map();
  return {
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

function fakeConfig (local) {
  let store = {};
  const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
  return {
    get: (p) => { const v = at(store, p); return v !== undefined ? v : at(local, p); },
    getLocal: (p) => at(local, p),
    replaceScopeConfig: (_scope, tree) => { store = tree; }
  };
}

async function load (local, rows) {
  const db = memoryKv();
  for (const [key, value] of Object.entries(rows)) await db.setPlatformKv(pc.ROW_PREFIX + key, JSON.stringify({ value, updatedAt: 1, updatedBy: BY }));
  const config = fakeConfig(local);
  const { keys } = await pc.loadScope(config, db, 'core-pcd');
  return { config, db, keys, notApplied: await pc.notAppliedRows(config, db) };
}

// key: [appliesAt, flags (stepUp, ownerOnly), capability]
const R = 'restart';
const L = 'live';
const OWNER = ['stepUp', 'ownerOnly'];
const KEYS = {
  'versioning.forceKeepHistory': [L, OWNER],
  'versioning.deletionMode': [L, OWNER],
  'versioning.deletionRecords.retentionDays': [L, OWNER],
  'uploads.maxSizeMb': [R, []],
  'uploads.maxFiles': [R, []],
  'webhooks.minIntervalMs': [L, []],
  'webhooks.maxRetries': [L, []],
  'webhooks.maxPerAccess': [L, []],
  'webhooks.maxPerUser': [L, []],
  'webhooks.maxScopes': [L, []],
  'webhooks.requestTimeoutMs': [L, []],
  'accessTracking.isActive': [R, OWNER],
  'user-account.delete': [L, OWNER],
  'updates.ignoreProtectedFields': [L, []],
  'auth.usernameChangeLimit': [L, OWNER],
  'managedStorage.onUserDelete': [L, OWNER, 'managedStorage'],
  'managedStorage.retentionDays': [L, OWNER, 'managedStorage'],
  'accountErasure.ledger.retentionDays': [L, OWNER],
  'account.maxEmails': [L, []],
  'account.emailVerification.tokenMaxAgeMs': [L, []],
  'account.emailVerification.resendCooldownMs': [L, ['stepUp']],
  'account.emailVerification.codeMaxAttempts': [L, []],
  'account.emailVerification.codeFailuresPerDay': [L, []],
  'account.emailVerification.requireAtRegistration': [L, ['stepUp']],
  'account.emailVerification.registrationCodeMaxAgeMs': [L, []],
  'account.emailVerification.registrationCodeMaxAttempts': [L, []],
  'account.emailVerification.registrationCodeResendCooldownMs': [L, ['stepUp']],
  'account.emailVerification.registrationCodeDailyLimit': [L, []],
  'account.emailVerification.registrationCodeFailuresPerDay': [L, []],
  'account.emailVerification.registrationProofMaxAgeMs': [L, []],
  'account.emailVerification.registrationCodesPerIpPerHour': [L, ['stepUp']],
  'account.emailVerification.addressesPerAccountPerDay': [L, ['stepUp']],
  'account.storageUsed.intervalHours': [R, []],
  'account.autoDeletion.enabled': [L, OWNER],
  'account.autoDeletion.dryRun': [L, OWNER],
  'account.autoDeletion.inactivity.defaultDays': [L, OWNER],
  'account.autoDeletion.inactivity.minDays': [L, OWNER],
  'account.autoDeletion.inactivity.maxDays': [L, OWNER],
  'account.autoDeletion.inactivity.countAppUse': [L, OWNER],
  'account.autoDeletion.userOverride': [L, OWNER],
  'account.autoDeletion.allowUserOptOut': [L, OWNER],
  'account.autoDeletion.date.minLeadDays': [L, OWNER],
  'account.autoDeletion.reminders.leadDays': [L, OWNER],
  'account.autoDeletion.reminders.minNoticeDays': [L, OWNER],
  'account.autoDeletion.sweepIntervalMs': [R, OWNER],
  'account.autoDeletion.maxDeletionsPerPass': [L, OWNER],
  'account.autoDeletion.transfer.claimWindowDays': [L, OWNER],
  'account.autoDeletion.suspension.graceDays': [L, OWNER],
  // Read before the store answers: through the boot cache ([PCB]).
  'integrity.isActive.events': [R, OWNER],
  'integrity.isActive.attachments': [R, OWNER],
  'integrity.isActive.accesses': ['host-restart', OWNER]
};
const FAMILIES = /^(versioning|integrity|uploads|webhooks|accessTracking|user-account|updates|audit|managedStorage|account|accountErasure|storages\.contentIndexes)\.|^auth\.usernameChangeLimit$/;

describe('[PCD] data policy in the platform store', function () {
  it('[PCD1] the keys of the data policy: when each applies, who may write it, its capability; none is sensitive', () => {
    const inSchema = Object.keys(SCHEMA).filter((k) => FAMILIES.test(k) && k !== 'managedStorage.userAccess.permissions').sort();
    assert.deepEqual(inSchema, Object.keys(KEYS).sort());
    for (const [key, [appliesAt, flags, capability = 'config']] of Object.entries(KEYS)) {
      const def = SCHEMA[key];
      assert.equal(def.appliesAt, appliesAt, key);
      assert.equal(def.sensitive, false, key + ': the value stays shown');
      assert.deepEqual(['stepUp', 'ownerOnly'].filter((f) => def[f] === true), flags, key);
      assert.equal(def.capability, capability, key);
    }
  });

  it('[PCD2] the values the schemas take and refuse', () => {
    const ok = (key, value) => pc.valueErrors(key, value) == null;
    for (const key of Object.keys(KEYS)) assert.ok(!ok(key, null), key + ' refuses null');
    assert.ok(ok('versioning.deletionMode', 'keep-authors'));
    for (const bad of ['keep', 'KEEP-NOTHING', '']) assert.ok(!ok('versioning.deletionMode', bad), bad);
    for (const good of [0, 1, 30, 36500]) assert.ok(ok('versioning.deletionRecords.retentionDays', good), String(good));
    for (const bad of [-1, 36501, 1.5, '30']) assert.ok(!ok('versioning.deletionRecords.retentionDays', bad), String(bad));
    assert.ok(ok('uploads.maxSizeMb', 50));
    for (const bad of [0, 1025, 1.5, '50']) assert.ok(!ok('uploads.maxSizeMb', bad), String(bad));
    assert.ok(ok('webhooks.minIntervalMs', 1000));
    assert.ok(!ok('webhooks.minIntervalMs', 999), 'a webhook is called at most once a second');
    // The limits of the unauthenticated mail paths: a row cannot turn them off.
    for (const key of ['account.emailVerification.registrationCodesPerIpPerHour', 'account.emailVerification.addressesPerAccountPerDay']) {
      assert.ok(!ok(key, 0), key + ' refuses 0');
      assert.ok(ok(key, 1), key);
    }
    for (const key of ['account.emailVerification.resendCooldownMs', 'account.emailVerification.registrationCodeResendCooldownMs']) {
      for (const bad of [0, 1, 9999]) assert.ok(!ok(key, bad), key + ' refuses ' + bad);
      assert.ok(ok(key, 10000), key);
    }
    assert.ok(ok('user-account.delete', []));
    assert.ok(ok('user-account.delete', ['adminToken', 'personalToken']));
    for (const bad of [['anyone'], ['adminToken', 'adminToken'], 'adminToken']) assert.ok(!ok('user-account.delete', bad), JSON.stringify(bad));
    assert.ok(ok('managedStorage.onUserDelete', 'erase'));
    assert.ok(!ok('managedStorage.onUserDelete', 'pseudonymise'));
    assert.ok(ok('accountErasure.ledger.retentionDays', 0), '0 keeps the records forever');
    assert.ok(!ok('managedStorage.retentionDays', 0));
    assert.ok(ok('account.autoDeletion.reminders.leadDays', [60, 30, 7, 1]));
    for (const bad of [[], [0], ['7'], Array.from({ length: 21 }, (_, i) => 100 - i)]) assert.ok(!ok('account.autoDeletion.reminders.leadDays', bad), JSON.stringify(bad));
    assert.ok(!ok('account.autoDeletion.sweepIntervalMs', 59999), 'the sweep runs at most once a minute');
    for (const good of [0, 30, 365]) assert.ok(ok('account.autoDeletion.suspension.graceDays', good), String(good));
    for (const bad of [-1, 366, 1.5, '30']) assert.ok(!ok('account.autoDeletion.suspension.graceDays', bad), String(bad));
    assert.ok(!ok('account.maxEmails', 21), 'the hard ceiling of emails');
  });

  it('[PCD3] the erasure ledger\'s retention: a row applies on a core only when it keeps the records at least as long as the core\'s own value', async () => {
    const shorter = await load({}, { 'accountErasure.ledger.retentionDays': 365 });
    assert.deepEqual(shorter.keys, [], 'the default (1825 days) is this core\'s own value');
    assert.match(shorter.notApplied.get('accountErasure.ledger.retentionDays').detail, /at least as long/);
    assert.equal(shorter.config.get('accountErasure:ledger:retentionDays'), undefined, 'the local value stays');
    for (const value of [3650, 0]) {
      const longer = await load({ accountErasure: { ledger: { retentionDays: 1825 } } }, { 'accountErasure.ledger.retentionDays': value });
      assert.deepEqual(longer.keys, ['accountErasure.ledger.retentionDays'], String(value));
      assert.equal(longer.config.get('accountErasure:ledger:retentionDays'), value);
    }
    const forever = await load({ accountErasure: { ledger: { retentionDays: 0 } } }, { 'accountErasure.ledger.retentionDays': 3650 });
    assert.deepEqual(forever.keys, [], 'a core that keeps them forever');
    const short = await load({ accountErasure: { ledger: { retentionDays: 30 } } }, { 'accountErasure.ledger.retentionDays': 365 });
    assert.deepEqual(short.keys, ['accountErasure.ledger.retentionDays'], 'a core with a shorter value of its own takes the longer one');
    // The load compares with the files (a row put straight into the store, at
    // least the files', applies; without a row the files' value is back); the
    // write side refuses lowering or deleting the row in force ([PCD8]).
    const lowered = await load({ accountErasure: { ledger: { retentionDays: 1825 } } }, { 'accountErasure.ledger.retentionDays': 2000 });
    assert.equal(lowered.config.get('accountErasure:ledger:retentionDays'), 2000, 'lowered from a longer row');
    const removed = await load({ accountErasure: { ledger: { retentionDays: 1825 } } }, {});
    assert.equal(removed.config.get('accountErasure:ledger:retentionDays'), 1825, 'the files\' value');
  });

  it('[PCD4] the checks of the areas: a value the boot would refuse is refused at write and not loaded', async () => {
    const problems = (local, key, value) => pc.crossCheckProblems(fakeConfig(local), key, value);
    // A webhook call timeout the boot refuses cannot pass the schema; one it takes passes the check.
    assert.deepEqual(await problems({}, 'webhooks.requestTimeoutMs', 2000), []);
    // Reminders in the wrong order, a preset outside the periods a user may choose.
    assert.equal((await problems({}, 'account.autoDeletion.reminders.leadDays', [1, 7])).length, 1);
    assert.equal((await problems({ account: { autoDeletion: { inactivity: { minDays: 90 } } } }, 'account.autoDeletion.inactivity.defaultDays', 30)).length, 1);
    // A preset with access tracking off, both ways.
    assert.match((await problems({ accessTracking: { isActive: false } }, 'account.autoDeletion.inactivity.defaultDays', 365))[0], /accessTracking/);
    assert.match((await problems({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, 'accessTracking.isActive', false))[0], /accessTracking/);
    assert.deepEqual(await problems({}, 'accessTracking.isActive', false), [], 'without a preset');
    // The registration gate without a mail configuration.
    assert.match((await problems({ services: { email: { enabled: false } } }, 'account.emailVerification.requireAtRegistration', true))[0], /mail configuration/);
    assert.deepEqual(await problems({}, 'account.emailVerification.requireAtRegistration', false), []);
    // And at a load.
    const loaded = await load({ account: { autoDeletion: { inactivity: { minDays: 90 } } } },
      { 'account.autoDeletion.inactivity.defaultDays': 30, 'account.autoDeletion.reminders.leadDays': [30, 7] });
    assert.deepEqual(loaded.keys, ['account.autoDeletion.reminders.leadDays']);
    assert.match(loaded.notApplied.get('account.autoDeletion.inactivity.defaultDays').detail, /outside/);
  });

  it('[PCD5] what records the administrators\' own acts or proves erasures stays in the files: no row can be written, nor is one loaded', async () => {
    const EVIDENCE = ['audit.active', 'audit.onUserDelete', 'audit.chain.active', 'audit.chain.checkpoint.everyRows', 'audit.chain.checkpoint.everySeconds',
      'audit.chain.checkpoint.privateKeyFile', 'audit.chain.checkpoint.keyId', 'audit.chain.checkpoint.anchorFile', 'audit.chain.checkpoint.anchorCommand',
      'audit.platformTrail.retentionDays', 'audit.platformTrail.pruneOnlyExported',
      'audit.platformTrail.filter.methods.include', 'audit.storage.filter.methods.exclude', 'audit.syslog.active',
      'accountErasure.ledger.enabled', 'accountErasure.ledger.hmacKey'];
    // (integrity.isActive.* take a row through the boot cache, [PCK19]; the algorithm re-hashes every checksum.)
    const BEFORE_THE_STORE = ['integrity.algorithm', 'storages.contentIndexes'];
    for (const key of [...EVIDENCE, ...BEFORE_THE_STORE]) {
      assert.equal(pc.keyDef(key), null, key + ' is not a key of the store');
      for (const other of Object.keys(SCHEMA)) assert.ok(!other.startsWith(key + '.') && !key.startsWith(other + '.'), key + ' / ' + other);
      await assert.rejects(pc.setEntry(memoryKv(), key, 1, BY), (err) => err instanceof pc.UnknownKeyError, key);
    }
    for (const key of ['audit.active', 'audit.onUserDelete', 'audit.chain.active', 'audit.chain.checkpoint.everyRows', 'audit.chain.checkpoint.everySeconds',
      'accountErasure.ledger.enabled']) assert.match(pc.NOT_IN_STORE[key], /administrators' own acts/, key);
    // A row put straight into the store is not loaded.
    const { keys, config } = await load({ audit: { platformTrail: { retentionDays: 2190 } } }, { 'audit.platformTrail.retentionDays': 30, 'audit.active': false });
    assert.deepEqual(keys, []);
    assert.equal(config.get('audit:platformTrail:retentionDays'), 2190);
    assert.equal(config.get('audit:active'), undefined);
  });

  it('[PCD6] the private hosts webhook calls may reach stay in each core\'s files: no row can be written, nor is one loaded', async () => {
    const key = 'webhooks.allowedPrivateHosts';
    assert.equal(pc.keyDef(key), null);
    assert.match(pc.NOT_IN_STORE[key], /private network/);
    await assert.rejects(pc.setEntry(memoryKv(), key, ['10.0.0.0/8'], BY), (err) => err instanceof pc.UnknownKeyError);
    const { keys, config } = await load({ webhooks: { allowedPrivateHosts: ['hooks.internal.example'] } },
      { [key]: ['0.0.0.0/1', '169.254.169.254'], 'webhooks.maxRetries': 3 });
    assert.deepEqual(keys, ['webhooks.maxRetries'], 'the other webhook keys still load');
    assert.deepEqual(config.get('webhooks:allowedPrivateHosts'), ['hooks.internal.example']);
  });

  it('[PCD7] a row cannot turn off the limits of the unauthenticated mail paths: 0 is refused at write and not loaded', async () => {
    const ZERO = {
      'account.emailVerification.registrationCodesPerIpPerHour': 0,
      'account.emailVerification.addressesPerAccountPerDay': 0,
      'account.emailVerification.resendCooldownMs': 0,
      'account.emailVerification.registrationCodeResendCooldownMs': 0
    };
    for (const [key, value] of Object.entries(ZERO)) {
      await assert.rejects(pc.setEntry(memoryKv(), key, value, BY), (err) => err instanceof pc.InvalidValueError, key);
      assert.equal(SCHEMA[key].stepUp, true, key + ' needs a recent second factor');
    }
    // A row put straight into the store: refused by the schema at the load.
    const files = { account: { emailVerification: { registrationCodesPerIpPerHour: 10, addressesPerAccountPerDay: 10, resendCooldownMs: 300000, registrationCodeResendCooldownMs: 60000 } } };
    const { keys, config } = await load(files, ZERO);
    assert.deepEqual(keys, [], 'no row of 0 is loaded');
    for (const key of Object.keys(ZERO)) assert.notEqual(config.get(key.split('.').join(':')), 0, key);
    // The files can still set 0.
    const off = await load({ account: { emailVerification: { registrationCodesPerIpPerHour: 0 } } }, {});
    assert.equal(off.config.get('account:emailVerification:registrationCodesPerIpPerHour'), 0);
  });

  it('[PCD8] the erasure ledger\'s retention only lengthens through a store write: a lower value, 0 to days, or the deletion of the row in force is refused', async () => {
    const key = 'accountErasure.ledger.retentionDays';
    const refused = (err) => err instanceof pc.LengthenOnlyError && err.key === key;
    const db = memoryKv();
    const stored = async () => JSON.parse(await db.getPlatformKv(pc.ROW_PREFIX + key)).value;
    // Without a row any value is written (applied per core by [PCD3]).
    await pc.setEntry(db, key, 3650, BY);
    await assert.rejects(pc.setEntry(db, key, 2000, BY), refused, 'lower');
    await assert.rejects(pc.unsetEntry(db, key, BY), refused, 'delete');
    assert.equal(await stored(), 3650, 'the row in force stays');
    await pc.setEntry(db, key, 3650, BY); // the same value: nothing written
    await pc.setEntry(db, key, 4000, BY);
    assert.equal(await stored(), 4000, 'raised');
    await pc.setEntry(db, key, 0, BY);
    assert.equal(await stored(), 0, 'forever');
    await assert.rejects(pc.setEntry(db, key, 36500, BY), refused, '0 to a number of days');
    await assert.rejects(pc.unsetEntry(db, key, BY), refused, 'delete of forever');
    assert.equal(await stored(), 0);
    assert.match(pc.lengthenOnlyRefusal(key, 0, 36500), /forever .* only lengthen.*--shorten-ledger-retention/);
    // The command-line escape (`allowShortening`, set by --shorten-ledger-retention only).
    await pc.setEntry(db, key, 3650, BY, { allowShortening: true });
    assert.equal(await stored(), 3650, '0 to days, allowed');
    await pc.setEntry(db, key, 30, BY, { allowShortening: true });
    assert.equal(await stored(), 30, 'lowered, allowed');
    await assert.rejects(pc.setEntry(db, key, 20, BY), refused, 'still refused without it');
    await pc.unsetEntry(db, key, BY, { allowShortening: true });
    assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + key), null, 'deleted, allowed');
    await pc.setEntry(db, key, 0, BY);
    // A seed only inserts where no row is: the row in force is kept.
    const seeded = await pc.seed(fakeConfig({ accountErasure: { ledger: { retentionDays: 30 } } }), db, BY, [key]);
    assert.deepEqual(seeded.written, []);
    assert.equal(await stored(), 0);
    // A malformed row (not loaded, not in force) may be replaced or deleted.
    await db.setPlatformKv(pc.ROW_PREFIX + key, JSON.stringify({ value: -5, updatedAt: 1, updatedBy: BY }));
    await pc.setEntry(db, key, 30, BY);
    await db.setPlatformKv(pc.ROW_PREFIX + key, JSON.stringify({ value: 'x', updatedAt: 1, updatedBy: BY }));
    await pc.unsetEntry(db, key, BY);
    assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + key), null);
    // No other key only lengthens.
    for (const [k, def] of Object.entries(SCHEMA)) if (k !== key) assert.equal(def.lengthenOnly, undefined, k);
  });
});
