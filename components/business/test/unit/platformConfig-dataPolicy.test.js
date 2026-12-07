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
  'versioning.forceKeepHistory': [R, OWNER],
  'versioning.deletionMode': [R, OWNER],
  'uploads.maxSizeMb': [R, []],
  'uploads.maxFiles': [R, []],
  'webhooks.minIntervalMs': [L, []],
  'webhooks.maxRetries': [L, []],
  'webhooks.maxPerAccess': [L, []],
  'webhooks.maxPerUser': [L, []],
  'webhooks.maxScopes': [L, []],
  'webhooks.requestTimeoutMs': [L, []],
  'webhooks.allowedPrivateHosts': [L, OWNER],
  'accessTracking.isActive': [R, ['stepUp']],
  'user-account.delete': [L, OWNER],
  'updates.ignoreProtectedFields': [L, []],
  'auth.usernameChangeLimit': [L, OWNER],
  'managedStorage.onUserDelete': [L, OWNER, 'managedStorage'],
  'managedStorage.retentionDays': [L, OWNER, 'managedStorage'],
  'accountErasure.ledger.retentionDays': [L, OWNER],
  'account.maxEmails': [L, []],
  'account.emailVerification.tokenMaxAgeMs': [L, []],
  'account.emailVerification.resendCooldownMs': [L, []],
  'account.emailVerification.codeMaxAttempts': [L, []],
  'account.emailVerification.codeFailuresPerDay': [L, []],
  'account.emailVerification.requireAtRegistration': [L, ['stepUp']],
  'account.emailVerification.registrationCodeMaxAgeMs': [L, []],
  'account.emailVerification.registrationCodeMaxAttempts': [L, []],
  'account.emailVerification.registrationCodeResendCooldownMs': [L, []],
  'account.emailVerification.registrationCodeDailyLimit': [L, []],
  'account.emailVerification.registrationCodeFailuresPerDay': [L, []],
  'account.emailVerification.registrationProofMaxAgeMs': [L, []],
  'account.emailVerification.registrationCodesPerIpPerHour': [L, []],
  'account.emailVerification.addressesPerAccountPerDay': [L, []],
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
  'account.autoDeletion.transfer.claimWindowDays': [L, OWNER]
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
    assert.ok(ok('uploads.maxSizeMb', 50));
    for (const bad of [0, 1025, 1.5, '50']) assert.ok(!ok('uploads.maxSizeMb', bad), String(bad));
    assert.ok(ok('webhooks.minIntervalMs', 1000));
    assert.ok(!ok('webhooks.minIntervalMs', 999), 'a webhook is called at most once a second');
    assert.ok(ok('webhooks.allowedPrivateHosts', ['hooks.internal.example', '10.1.2.0/24']));
    for (const bad of [['a b'], [''], ['x\n'], 'hooks.internal', ['a', 'a'], Array.from({ length: 101 }, (_, i) => 'h' + i)]) {
      assert.ok(!ok('webhooks.allowedPrivateHosts', bad), JSON.stringify(bad).slice(0, 40));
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
    assert.ok(!ok('account.maxEmails', 21), 'the hard ceiling of emails');
  });

  it('[PCD3] the erasure ledger\'s retention: a row lengthens it on a core, never shortens it there', async () => {
    const shorter = await load({}, { 'accountErasure.ledger.retentionDays': 365 });
    assert.deepEqual(shorter.keys, [], 'the default (1825 days) is this core\'s own value');
    assert.match(shorter.notApplied.get('accountErasure.ledger.retentionDays').detail, /never shorten/);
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
  });

  it('[PCD4] the checks of the areas: a value the boot would refuse is refused at write and not loaded', async () => {
    const problems = (local, key, value) => pc.crossCheckProblems(fakeConfig(local), key, value);
    // An SSRF allow-list entry that opens everything.
    assert.equal((await problems({}, 'webhooks.allowedPrivateHosts', ['0.0.0.0/0'])).length, 1);
    assert.deepEqual(await problems({}, 'webhooks.allowedPrivateHosts', ['10.1.2.0/24']), []);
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
    const EVIDENCE = ['audit.active', 'audit.onUserDelete', 'audit.platformTrail.retentionDays', 'audit.platformTrail.pruneOnlyExported',
      'audit.platformTrail.filter.methods.include', 'audit.storage.filter.methods.exclude', 'audit.syslog.active',
      'accountErasure.ledger.enabled', 'accountErasure.ledger.hmacKey'];
    const BEFORE_THE_STORE = ['integrity.isActive.events', 'integrity.isActive.accesses', 'integrity.isActive.attachments', 'integrity.algorithm', 'storages.contentIndexes'];
    for (const key of [...EVIDENCE, ...BEFORE_THE_STORE]) {
      assert.equal(pc.keyDef(key), null, key + ' is not a key of the store');
      for (const other of Object.keys(SCHEMA)) assert.ok(!other.startsWith(key + '.') && !key.startsWith(other + '.'), key + ' / ' + other);
      await assert.rejects(pc.setEntry(memoryKv(), key, 1, BY), (err) => err instanceof pc.UnknownKeyError, key);
    }
    for (const key of ['audit.active', 'audit.onUserDelete', 'accountErasure.ledger.enabled']) assert.match(pc.NOT_IN_STORE[key], /administrators' own acts/, key);
    // A row put straight into the store is not loaded.
    const { keys, config } = await load({ audit: { platformTrail: { retentionDays: 2190 } } }, { 'audit.platformTrail.retentionDays': 30, 'audit.active': false });
    assert.deepEqual(keys, []);
    assert.equal(config.get('audit:platformTrail:retentionDays'), 2190);
    assert.equal(config.get('audit:active'), undefined);
  });
});
