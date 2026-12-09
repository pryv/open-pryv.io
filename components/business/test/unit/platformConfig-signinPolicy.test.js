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
 * defaults never a minimum; the values a row cannot hold; the checks of the
 * areas; the files report's texts.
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
        if (name === skip) continue;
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
  'auth.passwordAttempts.freeFailures': [10, 3],
  'auth.passwordAttempts.baseSeconds': [1, 5],
  'auth.passwordAttempts.maxSeconds': [60, 600],
  'auth.passwordAttempts.windowSeconds': [300, 1800],
  'auth.passwordAttempts.perIp.maxFailures': [100, 20],
  'auth.passwordAttempts.perIp.windowSeconds': [300, 1800],
  'auth.sessionMaxAge': [14 * DAY, DAY],
  'auth.passwordResetRequestMaxAge': [2 * HOUR, 30 * MIN],
  'admin.session.ttlMinutes': [120, 30],
  'admin.session.stepUpMinutes': [10, 3],
  'services.mfa.attempts.perSession': [10, 3],
  'services.mfa.attempts.perAccountWindowSeconds': [300, 1800],
  'services.mfa.attempts.backoff.freeFailures': [5, 1],
  'services.mfa.attempts.backoff.baseSeconds': [1, 4],
  'services.mfa.attempts.backoff.maxSeconds': [60, 600]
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
    const keys = Object.keys(SCHEMA).filter((k) => /^(auth\.(password(?!ResetPageURL)|session|trusted)|admin\.session\.|services\.mfa\.)/.test(k)).sort();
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
    assert.deepEqual(Object.keys(SCHEMA).filter((k) => SCHEMA[k].floor?.zeroIsOff === true).sort(), ['auth.passwordAgeMaxDays', 'auth.passwordAttempts.perIp.maxFailures']);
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
    for (const [key, value] of [['auth.passwordAgeMaxDays', 3650], ['auth.passwordAttempts.perIp.maxFailures', 100000]]) {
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

  it('[PCF6] an operator value that is not of the key\'s order (a string in a file) is no minimum: the row applies, and a warning names the key once', async () => {
    const Logger = Object.getPrototypeOf(require('@pryv/boiler').getLogger('pcf-probe'));
    const original = Logger.warn;
    const warned = [];
    Logger.warn = function (...args) { warned.push(String(args[0])); return original.apply(this, args); };
    try {
      for (let i = 0; i < 2; i++) {
        const config = layered({ operator: treeOf('auth.passwordComplexityMinLength', '12') });
        const out = await load(config, { 'auth.passwordComplexityMinLength': 8 });
        assert.deepEqual(out.keys, ['auth.passwordComplexityMinLength']);
      }
      assert.equal(warned.filter((m) => m.includes('[platform-config-floor-unreadable]') && m.includes('auth.passwordComplexityMinLength')).length, 1, JSON.stringify(warned));
      // A floor refusal is warned once per row value (values no other test of this process loaded).
      for (const value of [6, 6, 7]) {
        const config = layered({ operator: treeOf('auth.passwordComplexityMinLength', 12) });
        await load(config, { 'auth.passwordComplexityMinLength': value });
      }
      const floors = warned.filter((m) => m.includes('[platform-config-floor]') && m.includes('auth.passwordComplexityMinLength'));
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

  it('[PCF11] every worker that extends sessions follows the store: the storages read the lifetimes at use, the HFS worker checks the store, the previews worker loads and checks it before it serves', () => {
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

  it('[PCF10] the files report: a line of a sign-in policy key is also this core\'s minimum', () => {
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
    assert.equal(equal.status, 'removable');
    assert.match(equal.reason, /also this core's minimum: without it a laxer row would apply here/);
    const stricter = report(files, 14);
    assert.equal(stricter.status, 'movable');
    assert.match(stricter.reason, /\(stricter\) applies; the line is this core's minimum/);
    const laxer = report(files, 8);
    assert.equal(laxer.status, 'floor');
    assert.match(laxer.reason, /not applied on this core.*stricter than 8/);
  });
});
