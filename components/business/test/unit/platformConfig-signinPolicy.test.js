/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCF] the sign-in policy keys the platform store may hold, and a core's own
 * minimum: the order of each key, the value the operator of a core set (any
 * layer but the store and the shipped defaults), a row laxer than it not
 * applied there (reason `floor`), a row at least as strict applied, the
 * defaults never a minimum; an operator value read as its readers read it,
 * failing closed when it has no rank; the values a row cannot hold (a
 * limiter laxer than the shipped default included), at write and at load;
 * the checks of the areas; the files report (a minimum is never removable);
 * the boot step of a worker.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');
const { SCHEMA, floorRank } = pc;
const { filesReport } = require('business/src/platformConfig/filesReport.ts');
const { createValidator } = require('utils/src/jsonValidator.ts');

const BY = Object.freeze({ kind: 'cli', coreId: 'other-core' });
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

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
    async deletePlatformKv (k) { rows.delete(k); },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
const merge = (low, high) => {
  if (high === undefined) return low;
  if (high == null || typeof high !== 'object' || Array.isArray(high) || low == null || typeof low !== 'object' || Array.isArray(low)) return high;
  const out = { ...low };
  for (const [k, v] of Object.entries(high)) out[k] = merge(low[k], v);
  return out;
};
const clone = (v) => v === undefined ? undefined : structuredClone(v);

/**
 * A configuration with boiler's layers: the platform store over the
 * operator's layer (`scope`, default `base`) over the shipped defaults
 * (`default-file`); `getScopeAndValue` as boiler answers it.
 */
function layered ({ defaults = {}, operator = {}, scope = 'base' } = {}) {
  let store = {};
  const local = (p) => merge(clone(at(defaults, p)), clone(at(operator, p)));
  return {
    get: (p) => merge(local(p), clone(at(store, p))),
    getLocal: local,
    getScopeAndValue: (p, skip) => {
      for (const [name, tree] of [['platform-store', store], [scope, operator], ['default-file', defaults]]) {
        if (name === skip || (Array.isArray(skip) && skip.includes(name))) continue;
        const v = at(tree, p);
        if (v !== undefined) return { scope: name, value: clone(v), info: '' };
      }
      return null;
    },
    replaceScopeConfig: (_scope, tree) => { store = tree; }
  };
}

/** A tree with `value` at the dotted `key`. */
function treeOf (key, value, base = {}) {
  const out = structuredClone(base);
  const segs = key.split('.');
  let node = out;
  for (const s of segs.slice(0, -1)) node = node[s] = node[s] ?? {};
  node[segs[segs.length - 1]] = value;
  return out;
}

const row = (key, value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

async function load (config, rows) {
  const db = memoryKv();
  for (const [key, value] of Object.entries(rows)) await db.setPlatformKv(pc.ROW_PREFIX + key, row(key, value));
  const { keys } = await pc.loadScope(config, db, 'core-pcf');
  return { keys, notApplied: await pc.notAppliedRows(config, db) };
}

// [lax, strict] values each row schema accepts (numbers), or [lax, strict] where only strict is a row value (booleans).
const PAIRS = {
  'auth.passwordComplexityMinLength': [8, 12],
  'auth.passwordComplexityMinCharCategories': [1, 3],
  'auth.passwordPreventReuseHistoryLength': [2, 5],
  'auth.passwordAgeMinDays': [0, 1],
  'auth.passwordAgeMaxDays': [180, 90],
  // The limiters: a row is never laxer than the shipped default, so the lax value of a pair is that default.
  'auth.passwordAttempts.freeFailures': [5, 3],
  'auth.passwordAttempts.baseSeconds': [2, 5],
  'auth.passwordAttempts.maxSeconds': [300, 600],
  'auth.passwordAttempts.windowSeconds': [900, 1800],
  'auth.passwordAttempts.perIp.maxFailures': [30, 20],
  'auth.passwordAttempts.perIp.windowSeconds': [900, 1800],
  'auth.sessionMaxAge': [14 * DAY, DAY],
  'auth.passwordResetRequestMaxAge': [2 * HOUR, 30 * MIN],
  'admin.session.ttlMinutes': [120, 30],
  'admin.session.stepUpMinutes': [10, 3],
  'services.mfa.attempts.perSession': [5, 3],
  'services.mfa.attempts.perAccountWindowSeconds': [900, 1800],
  'services.mfa.attempts.backoff.freeFailures': [3, 1],
  'services.mfa.attempts.backoff.baseSeconds': [2, 4],
  'services.mfa.attempts.backoff.maxSeconds': [300, 600]
};
// Each limiter key, with a value one step laxer than the shipped default (refused in a row).
const LAXER_THAN_DEFAULT = {
  'auth.passwordAttempts.freeFailures': 6,
  'auth.passwordAttempts.baseSeconds': 1,
  'auth.passwordAttempts.maxSeconds': 299,
  'auth.passwordAttempts.windowSeconds': 899,
  'auth.passwordAttempts.perIp.maxFailures': 31,
  'auth.passwordAttempts.perIp.windowSeconds': 899,
  'services.mfa.attempts.perSession': 6,
  'services.mfa.attempts.perAccountWindowSeconds': 899,
  'services.mfa.attempts.backoff.freeFailures': 4,
  'services.mfa.attempts.backoff.baseSeconds': 1,
  'services.mfa.attempts.backoff.maxSeconds': 299
};
const SWITCHES = {
  'admin.session.requireMfa': [false, true],
  'services.mfa.active': [false, true],
  'services.mfa.methods.totp.active': [false, true],
  'services.mfa.allowLoginWhenMethodInactive': [true, false]
};
// What the password expiry needs on a core (its cross-check): the password-reset mail and its page.
const MAIL_ON = { services: { email: { enabled: true, sendResetPassword: true } }, auth: { passwordResetPageURL: 'https://reset.example.com/' } };

describe('[PCF] sign-in policy in the platform store, and a core\'s own minimum', function () {
  afterEach(() => pc.setSchemaForTests(null));

  it('[PCF1] floorRank: higher, lower, lower with 0 off, the booleans; a value of another type has no rank', () => {
    assert.ok(floorRank({ stricter: 'higher' }, 12) > floorRank({ stricter: 'higher' }, 8));
    assert.ok(floorRank({ stricter: 'higher' }, 0) < floorRank({ stricter: 'higher' }, 1), '0 is the laxest of a higher order');
    assert.ok(floorRank({ stricter: 'lower' }, 3) > floorRank({ stricter: 'lower' }, 10));
    assert.ok(floorRank({ stricter: 'lower' }, 0) > floorRank({ stricter: 'lower' }, 1), 'without zeroIsOff, 0 is the strictest');
    assert.equal(floorRank({ stricter: 'lower', zeroIsOff: true }, 0), -Infinity);
    assert.ok(floorRank({ stricter: 'lower', zeroIsOff: true }, 100000) > floorRank({ stricter: 'lower', zeroIsOff: true }, 0));
    assert.equal(floorRank({ stricter: true }, true), 1);
    assert.equal(floorRank({ stricter: true }, false), 0);
    assert.equal(floorRank({ stricter: false }, false), 1);
    assert.equal(floorRank({ stricter: false }, true), 0);
    for (const bad of ['12', null, undefined, -1, NaN, Infinity, {}, [3]]) {
      assert.equal(floorRank({ stricter: 'higher' }, bad), null, JSON.stringify(bad));
      assert.equal(floorRank({ stricter: 'lower' }, bad), null, JSON.stringify(bad));
    }
    assert.equal(floorRank({ stricter: true }, 'true'), null);
    assert.equal(floorRank({ stricter: true }, 1), null);
  });

  it('[PCF2] the 25 keys: owner-only, step-up, live, shown in clear, capability config; every one but the trusted apps has an order', () => {
    // (The second factor by SMS has its own keys: [PLCS7], [PSEC2].)
    const keys = Object.keys(SCHEMA).filter((k) => /^(auth\.(password(?!ResetPageURL)|session|trusted)|admin\.session\.|services\.mfa\.(?!methods\.sms\.|defaultMethod$))/.test(k)).sort();
    assert.deepEqual(keys, [...Object.keys(PAIRS), ...Object.keys(SWITCHES), 'auth.trustedApps'].sort());
    assert.equal(keys.length, 25);
    for (const key of keys) {
      const def = SCHEMA[key];
      assert.equal(def.ownerOnly, true, key);
      assert.equal(def.stepUp, true, key);
      assert.equal(def.sensitive, false, key);
      assert.equal(def.appliesAt, 'live', key);
      assert.equal(def.capability, 'config', key);
      assert.equal(def.floor == null, key === 'auth.trustedApps', key + ' order');
    }
    assert.deepEqual(Object.keys(SCHEMA).filter((k) => SCHEMA[k].adminMfa === true).sort(), ['admin.session.requireMfa', 'services.mfa.active']);
    assert.deepEqual(Object.keys(SCHEMA).filter((k) => SCHEMA[k].floor?.zeroIsOff === true).sort(), ['auth.passwordAgeMaxDays', 'auth.passwordAttempts.perIp.maxFailures',
      'services.mfa.methods.sms.sendLimits.perCorePerHour', 'services.mfa.methods.sms.sendLimits.perDestinationPerDay', 'services.mfa.methods.sms.sendLimits.perUserPerHour']);
  });

  it('[PCF3] the values a row cannot hold: a limiter off, the second factor off, an expiry under 30 days, an any-origin trusted app', () => {
    const v = createValidator();
    const ok = (key, value) => v.validate(value, SCHEMA[key].schema) === true;
    for (const key of ['auth.passwordAttempts.baseSeconds', 'auth.passwordAttempts.maxSeconds', 'auth.passwordAttempts.perIp.maxFailures',
      'services.mfa.attempts.backoff.baseSeconds', 'services.mfa.attempts.backoff.maxSeconds']) {
      assert.equal(ok(key, 0), false, key + ' refuses 0 (off)');
    }
    assert.equal(ok('auth.passwordAttempts.perIp.maxFailures', 2), false, 'under 3');
    assert.equal(ok('auth.passwordAttempts.perIp.maxFailures', 3), true);
    for (const [key, [lax, strict]] of Object.entries(SWITCHES)) {
      assert.equal(ok(key, strict), true, key + ' accepts its strict value');
      assert.equal(ok(key, lax), false, key + ' refuses its lax value');
    }
    for (const days of [0, 30, 90, 3650]) assert.equal(ok('auth.passwordAgeMaxDays', days), true, String(days));
    for (const days of [1, 29, 3651, -1, 1.5]) assert.equal(ok('auth.passwordAgeMaxDays', days), false, String(days));
    assert.equal(ok('auth.passwordComplexityMinLength', 64), true);
    assert.equal(ok('auth.passwordComplexityMinLength', 65), false, 'within what the API accepts');
    assert.equal(ok('admin.session.ttlMinutes', 4), false, '5 minutes at least');
    assert.equal(ok('auth.sessionMaxAge', 5 * MIN - 1), false);
    assert.equal(ok('auth.passwordResetRequestMaxAge', 7 * DAY + 1), false);
    // Trusted apps: any entry with the origin `*` is refused, wherever it is in the list.
    const apps = 'auth.trustedApps';
    for (const good of ['pryv-platform-portal@https://admin.example.com', '*@https://*.example.com, app@https://x.example.com:8443',
      'a@https://x.example.com*', 'a@b@https://x.example.com']) {
      assert.equal(ok(apps, good), true, good);
    }
    for (const bad of ['app@*', '*@*', 'a@https://x.example.com, b@*', 'a@https://x.example.com,b @ * ,c@https://y.example.com', ' x@* ',
      'a@b@*', '', 'a@https://x.example.com\nb@https://y.example.com', 'x'.repeat(20001)]) {
      assert.equal(ok(apps, bad), false, JSON.stringify(bad));
    }
    // Near any origin: every host under a top-level domain or a public second level (the value check, part of valueErrors).
    for (const near of ['*@https://*.com', 'a@https://*.co.uk', '*@http://*.org:*', 'a@https://x.example.com, b@https://*.localhost']) {
      assert.equal(ok(apps, near), true, 'the pattern itself: ' + near);
      const errors = pc.valueErrors(apps, near);
      assert.ok(errors != null && /trusts every host under/.test(errors[0].message), near + ': ' + JSON.stringify(errors));
    }
    for (const fine of ['*@https://*.example.com', 'a@https://*.example.co.uk', 'a@https://*.pryv.me']) assert.equal(pc.valueErrors(apps, fine), null, fine);
    // A limiter row is never laxer than the default the release ships; the default and stricter values are accepted.
    for (const [key, value] of Object.entries(LAXER_THAN_DEFAULT)) {
      assert.equal(ok(key, value), false, key + ' refuses ' + value + ' (laxer than the shipped default)');
      assert.equal(ok(key, pc.SHIPPED_POLICY_DEFAULTS[key]), true, key + ' accepts the shipped default');
      assert.equal(ok(key, PAIRS[key][1]), true, key + ' accepts a stricter value');
    }
  });

  for (const [key, [lax, strict]] of Object.entries(PAIRS)) {
    it(`[PCF4] ${key}: a row stricter than the operator's value applies, a laxer one does not (floor), the defaults are no minimum, equal applies`, async () => {
      const path = pc.configPath(key);
      // (a) operator lax, row strict: applied.
      let config = layered({ defaults: MAIL_ON, operator: treeOf(key, lax) });
      let out = await load(config, { [key]: strict });
      assert.deepEqual(out.keys, [key], 'stricter row applied');
      assert.equal(config.get(path), strict);
      // (b) operator strict, row lax: not applied, the operator's value stays.
      config = layered({ defaults: MAIL_ON, operator: treeOf(key, strict) });
      out = await load(config, { [key]: lax });
      assert.deepEqual(out.keys, [], 'laxer row not applied');
      const why = out.notApplied.get(key);
      assert.equal(why?.reason, 'floor', JSON.stringify(why));
      assert.equal(why.local, strict);
      assert.match(why.detail, /in the files of this core, stricter than/);
      assert.equal(config.get(path), strict, 'the operator\'s value is effective');
      // (c) no operator value: applied.
      config = layered({ defaults: MAIL_ON });
      out = await load(config, { [key]: lax });
      assert.deepEqual(out.keys, [key]);
      // (d) the shipped default stricter than the row, no operator value: applied.
      config = layered({ defaults: treeOf(key, strict, MAIL_ON) });
      out = await load(config, { [key]: lax });
      assert.deepEqual(out.keys, [key], 'a default is no minimum');
      assert.equal(config.get(path), lax);
      // (e) equal: applied.
      config = layered({ defaults: MAIL_ON, operator: treeOf(key, strict) });
      out = await load(config, { [key]: strict });
      assert.deepEqual(out.keys, [key]);
    });
  }

  it('[PCF5] the switches: a row holds the strict value only, and applies whatever the operator wrote; the two "0 is off" keys: an operator 0 is no minimum', async () => {
    for (const [key, [lax, strict]] of Object.entries(SWITCHES)) {
      for (const operator of [lax, strict]) {
        const config = layered({ operator: treeOf(key, operator) });
        const out = await load(config, { [key]: strict });
        assert.deepEqual(out.keys, [key], key + ' over ' + operator + ': ' + JSON.stringify([...out.notApplied]));
        assert.equal(config.get(pc.configPath(key)), strict);
      }
    }
    for (const [key, value] of [['auth.passwordAgeMaxDays', 3650], ['auth.passwordAttempts.perIp.maxFailures', 30]]) {
      const config = layered({ defaults: MAIL_ON, operator: treeOf(key, 0) });
      const out = await load(config, { [key]: value });
      assert.deepEqual(out.keys, [key], key + ': 0 (off) is the laxest');
    }
    // Every other layer than the store and the shipped defaults is the operator's: the test scope, the environment.
    for (const scope of ['test', 'env', 'override-file', 'memory']) {
      const config = layered({ operator: treeOf('auth.passwordComplexityMinLength', 12), scope });
      const out = await load(config, { 'auth.passwordComplexityMinLength': 8 });
      assert.equal(out.notApplied.get('auth.passwordComplexityMinLength')?.reason, 'floor', scope);
    }
    for (const scope of ['defaults', 'default-file', 'service-defaults']) {
      const config = layered({ operator: treeOf('auth.passwordComplexityMinLength', 12), scope });
      const out = await load(config, { 'auth.passwordComplexityMinLength': 8 });
      assert.deepEqual(out.keys, ['auth.passwordComplexityMinLength'], scope + ' is a shipped default');
    }
  });

  it('[PCF6] an operator value is compared as the readers read it: a number written as text is that number; one that still has no rank fails closed (no row applied, warned once)', async () => {
    const Logger = Object.getPrototypeOf(require('@pryv/boiler').getLogger('pcf-probe'));
    const original = Logger.warn;
    const warned = [];
    Logger.warn = function (...args) { warned.push(String(args[0])); return original.apply(this, args); };
    try {
      const key = 'auth.passwordComplexityMinLength';
      // '12' in the files: the password rules compare it as 12, so it is a minimum of 12.
      let config = layered({ operator: treeOf(key, '12') });
      let out = await load(config, { [key]: 8 });
      assert.deepEqual(out.keys, [], 'a laxer row is not applied over a quoted 12');
      assert.equal(out.notApplied.get(key)?.reason, 'floor');
      assert.equal(out.notApplied.get(key).local, '12');
      assert.match(out.notApplied.get(key).detail, /"12" \(read as 12\) in the files of this core, stricter than 8/);
      assert.equal(config.get('auth:passwordComplexityMinLength'), '12', 'the operator\'s value is effective');
      config = layered({ operator: treeOf(key, '12') });
      out = await load(config, { [key]: 14 });
      assert.deepEqual(out.keys, [key], 'a stricter row applies');
      // The same through the readers that call Number(): the administrator session lifetime, a limiter.
      config = layered({ operator: treeOf('admin.session.ttlMinutes', '15') });
      out = await load(config, { 'admin.session.ttlMinutes': 120 });
      assert.equal(out.notApplied.get('admin.session.ttlMinutes')?.reason, 'floor', 'ttlMinutes "15"');
      config = layered({ operator: treeOf('auth.passwordAttempts.maxSeconds', '3600') });
      out = await load(config, { 'auth.passwordAttempts.maxSeconds': 600 });
      assert.equal(out.notApplied.get('auth.passwordAttempts.maxSeconds')?.reason, 'floor', 'maxSeconds "3600"');
      // A value with no rank after that: no row applies on this core (stricter ones included), warned once per row value.
      for (const value of [14, 14, 16]) {
        config = layered({ operator: treeOf(key, 'twelve') });
        out = await load(config, { [key]: value });
        assert.deepEqual(out.keys, [], 'fails closed for ' + value);
        assert.equal(out.notApplied.get(key)?.reason, 'floor');
        assert.match(out.notApplied.get(key).detail, /file value not comparable/);
        assert.equal(config.get('auth:passwordComplexityMinLength'), 'twelve');
      }
      const unreadable = warned.filter((m) => m.includes('[platform-config-floor]') && m.includes('file value not comparable'));
      assert.equal(unreadable.length, 2, JSON.stringify(unreadable));
      // A switch row holds the strict value only: it applies whatever the operator wrote.
      config = layered({ operator: treeOf('services.mfa.methods.totp.active', 'maybe') });
      out = await load(config, { 'services.mfa.methods.totp.active': true });
      assert.deepEqual(out.keys, ['services.mfa.methods.totp.active']);
      // A floor refusal is warned once per row value (values no other test of this process loaded).
      const before = warned.length;
      for (const value of [6, 6, 7]) {
        const config = layered({ operator: treeOf('auth.passwordComplexityMinLength', 12) });
        await load(config, { 'auth.passwordComplexityMinLength': value });
      }
      const floors = warned.slice(before).filter((m) => m.includes('[platform-config-floor]') && m.includes('auth.passwordComplexityMinLength'));
      assert.equal(floors.length, 2, JSON.stringify(floors));
    } finally {
      Logger.warn = original;
    }
  });

  it('[PCF7] the order of the reasons: ignore, pin, floor, the key\'s local check, its cross-check', async () => {
    const key = 'auth.passwordComplexityMinLength';
    const real = async (extra) => (await load(layered({ operator: { auth: { passwordComplexityMinLength: 12 }, ...extra } }), { [key]: 8 })).notApplied.get(key);
    assert.equal((await real({ platform: { configStore: { ignore: true } } })).reason, 'ignored');
    assert.equal((await real({ platform: { configStore: { localOnly: [key] } } })).reason, 'pinned');
    assert.equal((await real({})).reason, 'floor');
    pc.setSchemaForTests({
      'x.n': {
        schema: { type: 'integer', minimum: 0, maximum: 100 },
        appliesAt: 'live',
        sensitive: false,
        capability: 'config',
        floor: { stricter: 'higher' },
        localCheck: (_config, value) => value === 13 ? 'local check refuses 13' : null,
        crossCheck: async (config) => config.get('x:n') === 14 ? ['cross-check refuses 14'] : []
      }
    });
    const reason = async (operator, value) => (await load(layered({ operator }), { 'x.n': value })).notApplied.get('x.n') ?? null;
    assert.equal((await reason({ x: { n: 50 } }, 13)).reason, 'floor', 'the floor before the local check');
    assert.equal((await reason({}, 13)).detail, 'local check refuses 13');
    assert.equal((await reason({ x: { n: 10 } }, 14)).detail, 'cross-check refuses 14');
    assert.equal(await reason({ x: { n: 10 } }, 60), null);
  });

  it('[PCF8] operatorLocal on this core\'s configuration: a value of the shipped defaults only is none, the test scope\'s is the operator\'s; no other layer gives a default for these keys', async () => {
    const config = await require('@pryv/boiler').getConfig();
    const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');
    assert.equal(config.get('auth:passwordAttempts:maxSeconds'), 300, 'default-config.yml');
    assert.equal(pc.operatorLocal(config, 'auth:passwordAttempts:maxSeconds'), undefined, 'a default is no minimum');
    assert.equal(pc.operatorLocal(config, 'auth:passwordAttempts:perIp:maxFailures'), 0, 'set by the test configuration file');
    const restore = injectTestConfigSnapshot({ auth: { passwordAttempts: { maxSeconds: 900 } } });
    try {
      assert.equal(pc.operatorLocal(config, 'auth:passwordAttempts:maxSeconds'), 900);
    } finally {
      restore();
    }
    // Each scope that defines a key of this batch: a shipped one, or an operator's file here (the test configuration).
    const allowed = new Set(['defaults', 'default-file', 'service-defaults', 'base', 'test', 'platform-store', 'memory']);
    for (const key of [...Object.keys(PAIRS), ...Object.keys(SWITCHES), 'auth.trustedApps']) {
      for (const [name, store] of Object.entries(config.store.stores)) {
        if (store.get(pc.configPath(key)) !== undefined) assert.ok(allowed.has(name), key + ' is defined by scope ' + name);
      }
    }
  });

  it('[PCF9] the checks of the areas: password ages, the expiry needs the reset mail, the trusted apps parse, the second factor and the administrator sessions', async () => {
    const reader = (tree) => ({ get: (p) => at(tree, p) });
    const age = async (tree, key, value) => pc.crossCheckProblems(reader(tree), key, value);
    assert.match((await age({ ...MAIL_ON, auth: { ...MAIL_ON.auth, passwordAgeMaxDays: 90 } }, 'auth.passwordAgeMinDays', 90))[0], /not below/);
    assert.deepEqual(await age({ ...MAIL_ON, auth: { ...MAIL_ON.auth, passwordAgeMaxDays: 90 } }, 'auth.passwordAgeMinDays', 1), []);
    assert.deepEqual(await age({ ...MAIL_ON, auth: { ...MAIL_ON.auth, passwordAgeMinDays: 10 } }, 'auth.passwordAgeMaxDays', 0), [], 'no expiry');
    assert.match((await age({}, 'auth.passwordAgeMaxDays', 90))[0], /password-reset mail/);
    assert.match((await age({ services: { email: { enabled: true, sendResetPassword: true } } }, 'auth.passwordAgeMaxDays', 90))[0], /password-reset mail/, 'no page');
    assert.deepEqual(await age(MAIL_ON, 'auth.passwordAgeMaxDays', 90), []);
    const apps = async (value) => pc.crossCheckProblems(reader({ auth: { trustedApps: 'a@https://a.example.com' } }), 'auth.trustedApps', value);
    assert.deepEqual(await apps('pryv-platform-portal@https://admin.example.com'), []);
    assert.match((await apps('a@ftp:'))[0], /invalid/);
    assert.match((await apps('nothing-here'))[0], /invalid/);
    assert.match((await apps(' , '))[0], /no entry/);
    assert.match((await pc.crossCheckProblems(reader({ services: { mfa: { active: true, methods: { totp: { active: true, digits: 6 } } } } }),
      'services.mfa.methods.totp.active', true)).join(), /^$/);
    assert.equal(typeof SCHEMA['services.mfa.active'].crossCheck, 'function');
    assert.match((await pc.crossCheckProblems(reader({ admin: { session: { ttlMinutes: 60 } } }), 'admin.session.stepUpMinutes', 120)).join(), /stepUpMinutes/);
  });

  it('[PCF11] the boot step of a worker loads the store and follows a change: the lifetime the storages resolve at use is the row, then the changed row at the next check', async function () {
    this.timeout(10000);
    const { runPlatformConfigBoot, stopPlatformConfigPolling } = require('business/src/platformConfig/boot.ts');
    const { resolveMaxAge } = require('storages/interfaces/_shared/maxAge.ts');
    const db = memoryKv();
    await pc.setEntry(db, 'auth.sessionMaxAge', DAY, BY);
    const config = layered({ defaults: { auth: { sessionMaxAge: 14 * DAY } }, operator: { core: { id: 'core-pcf11' }, platform: { configPollSeconds: 1 } } });
    // What StorageLayer hands the engines: a function read at each session and touch.
    const sessionMaxAge = () => config.get('auth:sessionMaxAge');
    assert.equal(resolveMaxAge(sessionMaxAge, 14 * DAY), 14 * DAY, 'before the boot step: the files');
    stopPlatformConfigPolling();
    try {
      const loaded = await runPlatformConfigBoot({ config, db, logger: { info: () => {}, warn: () => {} } });
      assert.deepEqual(loaded.keys, ['auth.sessionMaxAge']);
      assert.equal(resolveMaxAge(sessionMaxAge, 14 * DAY), DAY, 'the row, at the next use');
      await pc.setEntry(db, 'auth.sessionMaxAge', 2 * DAY, BY);
      const deadline = Date.now() + 5000;
      while (resolveMaxAge(sessionMaxAge, 14 * DAY) !== 2 * DAY && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(resolveMaxAge(sessionMaxAge, 14 * DAY), 2 * DAY, 'the changed row, after the periodic check');
    } finally {
      stopPlatformConfigPolling();
    }
  });

  it('[PCF12] source check of the wiring (not behavioural: [PCF11] and [SMXA] are): the storages get the lifetimes as functions, the HFS worker runs the boot step with polling, the previews worker runs it after its storages and before it serves', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(require.resolve('business/package.json'), '../../..');
    const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
    const layer = read('components/storage/src/StorageLayer.ts');
    assert.match(layer, /const sessionMaxAge = \(\) => config\.get\('auth:sessionMaxAge'\)/);
    assert.match(layer, /const passwordResetRequestMaxAge = \(\) => config\.get\('auth:passwordResetRequestMaxAge'\)/);
    const hfs = read('components/hfs-server/src/application.ts');
    assert.match(hfs, /runPlatformConfigBoot\(\{ config, logger: getLogger\('platform-config'\) \}\)/);
    assert.doesNotMatch(hfs, /poll: false/);
    const previews = read('components/previews-server/src/server.ts');
    const storageAt = previews.indexOf('await storage.getStorageLayer()');
    const bootAt = previews.indexOf('runPlatformConfigBoot({ config, logger: getLogger(\'platform-config\') })');
    const listenAt = previews.indexOf('server.listen(');
    assert.ok(storageAt > 0 && bootAt > storageAt && listenAt > bootAt, 'after the storages, before it serves');
    assert.doesNotMatch(previews, /poll: false/);
  });

  it('[PCF10] the files report: a line of a sign-in policy key is this core\'s minimum, reported floor, never removable', () => {
    const defaults = { auth: { passwordComplexityMinLength: 0 } };
    const scopes = (base) => [
      { name: 'memory', tree: {} },
      { name: 'platform-store', tree: {} },
      { name: 'base', tree: base },
      { name: 'default-file', tree: defaults }
    ];
    const reader = (local) => ({ get: (p) => at(local, p), getLocal: (p) => at(local, p) });
    const report = (local, value) => filesReport({
      scopes: scopes(local),
      rows: new Map([['auth.passwordComplexityMinLength', { key: 'auth.passwordComplexityMinLength', value, updatedAt: 1, updatedBy: BY }]]),
      config: reader(local)
    }).find((l) => l.key === 'auth.passwordComplexityMinLength');
    const files = { auth: { passwordComplexityMinLength: 12 } };
    const equal = report(files, 12);
    assert.equal(equal.status, 'floor');
    assert.match(equal.reason, /equal to the platform store row; this line is this core's minimum .*removing it drops this core's minimum/);
    const stricter = report(files, 14);
    assert.equal(stricter.status, 'floor');
    assert.match(stricter.reason, /\(stricter\) applies; this line is this core's minimum/);
    const laxer = report(files, 8);
    assert.equal(laxer.status, 'floor');
    assert.match(laxer.reason, /not applied on this core.*stricter than 8/);
    // No row: still the core's minimum (the store can hold it for the others); equal to the default: still a minimum.
    const noRow = filesReport({ scopes: scopes(files), rows: new Map(), config: reader(files) }).find((l) => l.key === 'auth.passwordComplexityMinLength');
    assert.equal(noRow.status, 'floor');
    assert.match(noRow.reason, /removing it drops this core's minimum \(the platform store can hold the key/);
    const atDefault = { auth: { passwordComplexityMinLength: 0 } };
    const asDefault = filesReport({ scopes: scopes(atDefault), rows: new Map(), config: reader(atDefault) }).find((l) => l.key === 'auth.passwordComplexityMinLength');
    assert.equal(asDefault.status, 'floor', 'equal to the default, still never removable');
  });

  it('[PCF13] rows put straight into the store that a row may not hold are not loaded: the second factor off, an any-origin or near-any trusted app, a limiter laxer than the shipped default', async () => {
    const LAX = {
      'services.mfa.active': false,
      'admin.session.requireMfa': false,
      'services.mfa.methods.totp.active': false,
      'services.mfa.allowLoginWhenMethodInactive': true,
      'auth.trustedApps': 'pryv-platform-portal@https://admin.example.com, x@*',
      ...LAXER_THAN_DEFAULT
    };
    for (const [key, value] of Object.entries(LAX)) {
      const config = layered({ defaults: treeOf(key, typeof value === 'boolean' ? !value : PAIRS[key]?.[0] ?? 'a@https://a.example.com') });
      const before = config.get(pc.configPath(key));
      const out = await load(config, { [key]: value });
      assert.deepEqual(out.keys, [], key + ' = ' + JSON.stringify(value) + ' is not loaded');
      assert.deepEqual(config.get(pc.configPath(key)), before, key + ': the local value stays');
    }
    const near = layered({ defaults: { auth: { trustedApps: 'a@https://a.example.com' } } });
    assert.deepEqual((await load(near, { 'auth.trustedApps': '*@https://*.com' })).keys, [], 'near any origin');
    assert.equal(near.get('auth:trustedApps'), 'a@https://a.example.com');
    // Shared hosting suffixes and registry second levels: refused; a domain of one's own, or under them, is not.
    for (const host of ['github.io', 'pages.dev', 'vercel.app', 'netlify.app', 'herokuapp.com', 'azurewebsites.net', 'cloudfront.net', 'appspot.com',
      'web.app', 'firebaseapp.com', 'onrender.com', 'fly.dev', 'workers.dev', 'me.uk', 'asso.fr', 'gouv.fr', 'co.uk']) {
      assert.match(pc.nearAnyOriginProblem('a@https://*.' + host) ?? '', /trusts every host under/, host);
    }
    for (const host of ['example.com', 'pryv.me', 'myorg.github.io', 'example.co.uk']) assert.equal(pc.nearAnyOriginProblem('a@https://*.' + host), null, host);
  });

  it('[PCF14] the shipped defaults of the limiters, lifetimes and administrator sessions equal default-config.yml and the readers\' fallbacks; a lifetime of 0 or text in the files reads as the default; the seed skips a file value laxer than the default', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const yaml = require('js-yaml');
    const root = path.resolve(require.resolve('business/package.json'), '../../..');
    const shipped = yaml.load(fs.readFileSync(path.join(root, 'config/default-config.yml'), 'utf8'));
    for (const [key, value] of Object.entries(pc.SHIPPED_POLICY_DEFAULTS)) assert.equal(at(shipped, pc.configPath(key)), value, key + ' in default-config.yml');
    const { normalizePasswordAttempts } = require('business/src/auth/passwordAttempts.ts');
    const { normalizeMfaConfig } = require('business/src/mfa/index.ts');
    const { describeAdminConfig } = require('business/src/admin/config.ts');
    const attempts = normalizePasswordAttempts({});
    const mfa = normalizeMfaConfig({ active: true }).attempts;
    const fallbacks = {
      'auth.passwordAttempts.freeFailures': attempts.backoff.freeFailures,
      'auth.passwordAttempts.baseSeconds': attempts.backoff.baseSeconds,
      'auth.passwordAttempts.maxSeconds': attempts.backoff.maxSeconds,
      'auth.passwordAttempts.windowSeconds': attempts.windowSeconds,
      'auth.passwordAttempts.perIp.maxFailures': attempts.perIp.maxFailures,
      'auth.passwordAttempts.perIp.windowSeconds': attempts.perIp.windowSeconds,
      'services.mfa.attempts.perSession': mfa.perSession,
      'services.mfa.attempts.perAccountWindowSeconds': mfa.perAccountWindowSeconds,
      'services.mfa.attempts.backoff.freeFailures': mfa.backoff.freeFailures,
      'services.mfa.attempts.backoff.baseSeconds': mfa.backoff.baseSeconds,
      'services.mfa.attempts.backoff.maxSeconds': mfa.backoff.maxSeconds,
      'admin.session.ttlMinutes': describeAdminConfig({ get: () => undefined }).value.session.ttlMs / MIN,
      'admin.session.stepUpMinutes': describeAdminConfig({ get: () => undefined }).value.session.stepUpMs / MIN
    };
    for (const [key, value] of Object.entries(fallbacks)) assert.equal(value, pc.SHIPPED_POLICY_DEFAULTS[key], key + ': the reader\'s fallback');
    // Lifetimes: the engines read 0 or a text as their default (14 days, 1 hour): ranked as that default.
    for (const local of [0, '3600000', -5]) {
      let config = layered({ operator: { auth: { sessionMaxAge: local } } });
      let out = await load(config, { 'auth.sessionMaxAge': DAY });
      assert.deepEqual(out.keys, ['auth.sessionMaxAge'], JSON.stringify(local) + ' is no stricter than 1 day');
      config = layered({ operator: { auth: { sessionMaxAge: local } } });
      out = await load(config, { 'auth.sessionMaxAge': 30 * DAY });
      assert.equal(out.notApplied.get('auth.sessionMaxAge')?.reason, 'floor', JSON.stringify(local) + ' reads as 14 days, stricter than 30');
      assert.match(out.notApplied.get('auth.sessionMaxAge').detail, /read as 1209600000/);
    }
    const reset = layered({ operator: { auth: { passwordResetRequestMaxAge: 0 } } });
    assert.deepEqual((await load(reset, { 'auth.passwordResetRequestMaxAge': 30 * MIN })).keys, ['auth.passwordResetRequestMaxAge']);
    // The seed: a file value laxer than the shipped default is not copied; one at least as strict is.
    const files = layered({ operator: { auth: { passwordAttempts: { freeFailures: 100, maxSeconds: 600 } } } });
    const db = memoryKv();
    const seeded = await pc.seed(files, db, BY, ['auth.passwordAttempts.freeFailures', 'auth.passwordAttempts.maxSeconds']);
    assert.deepEqual(seeded.written, ['auth.passwordAttempts.maxSeconds']);
    assert.deepEqual(seeded.skipped, [{ key: 'auth.passwordAttempts.freeFailures', reason: 'the local value does not match the schema' }]);
  });
});
