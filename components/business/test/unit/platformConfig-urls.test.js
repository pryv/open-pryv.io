/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCB] the sign-in pages, allow-lists and portal addresses the platform
 * store may hold: the values their schemas take, and the cross-checks made at
 * each load, which keep a core's own value where a row would make its
 * configuration invalid.
 */

const assert = require('node:assert/strict');
const pc = require('business/src/platformConfig/index.ts');
const { describeAdminConfig, portalUrl } = require('business/src/admin/config.ts');
const { SCHEMA } = pc;

const BY = Object.freeze({ kind: 'cli', coreId: 'other-core' });

/** A platform KV in memory. */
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

/** A configuration whose `platform-store` scope sits above the files. */
function fakeConfig (local) {
  let store = {};
  const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
  return {
    get: (p) => { const v = at(store, p); return v !== undefined ? v : at(local, p); },
    getLocal: (p) => at(local, p),
    replaceScopeConfig: (_scope, tree) => { store = tree; }
  };
}

/** What a core with these files loads from these rows. */
async function load (local, rows) {
  const db = memoryKv();
  for (const [key, value] of Object.entries(rows)) await db.setPlatformKv(pc.ROW_PREFIX + key, JSON.stringify({ value, updatedAt: 1, updatedBy: BY }));
  const config = fakeConfig(local);
  const { keys } = await pc.loadScope(config, db, 'core-pcb');
  return { config, db, keys, notApplied: await pc.notAppliedRows(config, db) };
}

const SITES = { hostedSites: { admin: { proxy: 'https://portal.example.com/' } }, dnsLess: { isActive: false }, dns: { domain: 'example.com' } };

describe('[PCB] sign-in pages, allow-lists and portal addresses in the platform store', function () {
  it('[PCB1] the values the schemas take and refuse', () => {
    const ok = (key, value) => pc.valueErrors(key, value) == null;
    const pages = ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'access.defaultAuthUrl', 'oauth.consentUrl', 'portal.url'];
    for (const key of pages) {
      for (const good of ['https://account.example.com/page', 'http://localhost:3000/page']) assert.ok(ok(key, good), key + ' ' + good);
      for (const bad of ['javascript:alert(1)', 'ftp://x.example.com', 'https://user:pw@x.example.com/', 'https://x.example.com/a b', 'https://x.example.com/"',
        'https://x.example.com/\n', 'https://x.example.com/\u0001', 'https://x\u007f.example.com/', 'x.example.com', null, 3, ['https://x.example.com'], 'https://x.example.com/' + 'a'.repeat(2048)]) assert.ok(!ok(key, bad), key + ' ' + JSON.stringify(bad));
    }
    for (const key of ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'access.defaultAuthUrl']) assert.ok(!ok(key, ''), key + ': no empty page');
    for (const key of ['oauth.consentUrl', 'portal.url', 'portal.site', 'access.returnOrigins']) assert.ok(ok(key, ''), key + ': the empty string is "none"');
    for (const bad of ['https://p.example.com/?q=1', 'https://p.example.com/#f', 'https://p.example.com?q']) assert.ok(!ok('portal.url', bad), bad);
    assert.ok(ok('auth.passwordResetPageURL', 'https://a.example.com/reset?pryvServiceInfoUrl=https%3A%2F%2Fx'), 'a page may carry a query');

    assert.ok(ok('access.trustedAuthUrls', []));
    assert.ok(ok('access.trustedAuthUrls', ['https://auth.example.com/my-auth/']));
    for (const bad of [['https://a.example.com', 'https://a.example.com'], ['javascript:alert(1)'], 'https://a.example.com', [null],
      Array.from({ length: 101 }, (_, i) => 'https://a' + i + '.example.com')]) assert.ok(!ok('access.trustedAuthUrls', bad), JSON.stringify(bad).slice(0, 80));
    assert.ok(ok('access.returnOrigins', 'my-app@https://app.example.com, dev@http://localhost:*'));
    for (const bad of ['a@https://b\n', 'x'.repeat(20001), ['a@https://b'], null]) assert.ok(!ok('access.returnOrigins', bad), String(bad).slice(0, 40));
    for (const key of ['access.logoHosts', 'oauth.logoHosts']) {
      for (const good of [[], ['logos.example.com'], ['Logos.Example.com', 'cdn.example.org:8443', 'xn--bcher-kva.example']]) assert.ok(ok(key, good), key + JSON.stringify(good));
      for (const bad of [['https://logos.example.com'], ['logos.example.com/x'], ['logos.example.com:443'], ['logos.example.com.'], ['a@b'], [''], ['*'], 'logos.example.com',
        ['a.example', 'a.example']]) assert.ok(!ok(key, bad), key + JSON.stringify(bad));
    }
    for (const good of ['admin', 'my-portal1']) assert.ok(ok('portal.site', good), good);
    for (const bad of ['Admin', '-a', 'a.b', 'a'.repeat(64), null]) assert.ok(!ok('portal.site', bad), String(bad));
    assert.ok(ok('portal.cors.allowedOrigins', ['https://portal.example.com', 'http://localhost:3000']));
    for (const bad of [['*'], ['null'], ['https://p.example.com/'], ['https://P.example.com'], ['https://u@p.example.com'], ['p.example.com'],
      Array.from({ length: 51 }, (_, i) => 'https://p' + i + '.example.com')]) assert.ok(!ok('portal.cors.allowedOrigins', bad), JSON.stringify(bad).slice(0, 60));
    assert.ok(ok('portal.customCapabilities', ['x-reports', 'x-a1']));
    for (const bad of [['users'], ['x-'], ['x-A'], ['x-a', 'x-a'], ['x-' + 'a'.repeat(41)], Array.from({ length: 51 }, (_, i) => 'x-' + i)]) {
      assert.ok(!ok('portal.customCapabilities', bad), JSON.stringify(bad).slice(0, 60));
    }
  });

  it('[PCB2] who may write them: second factor, owner, lockout guard; all applied live', () => {
    const { CUSTOM_CAPABILITY_RE, MAX_CUSTOM_CAPABILITIES } = require('business/src/admin/capabilities.ts');
    const flags = {
      'service.account': ['stepUp', 'ownerOnly'],
      'auth.passwordResetPageURL': ['stepUp', 'ownerOnly'],
      'auth.emailVerificationPageURL': ['stepUp', 'ownerOnly'],
      'access.defaultAuthUrl': ['stepUp', 'ownerOnly'],
      'access.trustedAuthUrls': ['stepUp', 'ownerOnly'],
      'access.returnOrigins': ['stepUp', 'ownerOnly'],
      'access.logoHosts': ['stepUp', 'ownerOnly'],
      'oauth.consentUrl': ['stepUp', 'ownerOnly'],
      'oauth.logoHosts': ['stepUp', 'ownerOnly'],
      'portal.site': ['stepUp', 'ownerOnly', 'portalOrigin'],
      'portal.url': ['stepUp', 'ownerOnly', 'portalOrigin'],
      'portal.cors.allowedOrigins': ['stepUp', 'ownerOnly', 'portalOrigin'],
      'portal.customCapabilities': []
    };
    for (const [key, expected] of Object.entries(flags)) {
      const def = SCHEMA[key];
      assert.equal(def.appliesAt, 'live', key);
      assert.equal(def.sensitive, false, key + ': the value stays shown');
      assert.deepEqual(['stepUp', 'ownerOnly', 'portalOrigin'].filter((f) => def[f] === true), expected, key);
      assert.equal(def.capability, key.startsWith('oauth.') ? 'oauthClients' : 'config', key);
    }
    const names = SCHEMA['portal.customCapabilities'].schema;
    assert.equal(names.items.pattern, CUSTOM_CAPABILITY_RE.source);
    assert.equal(names.maxItems, MAX_CUSTOM_CAPABILITIES);
  });

  it('[PCB3] a portal row this core cannot apply (a site it does not serve, an origin the checks refuse) is not loaded: its own value stays and the configuration stays valid', async () => {
    const without = await load({ portal: { site: null, url: 'https://portal.example.com/' } }, { 'portal.site': 'admin' });
    assert.deepEqual(without.keys, []);
    assert.match(without.notApplied.get('portal.site').detail, /not configured in hostedSites/);
    assert.equal(portalUrl(without.config), 'https://portal.example.com/');
    const served = await load({ ...SITES, portal: { site: null } }, { 'portal.site': 'admin' });
    assert.deepEqual(served.keys, ['portal.site']);
    assert.equal(portalUrl(served.config), 'https://admin.example.com/');
    // Accepted by the schema, refused by the checks of the area (read at each administration call, where a problem would throw).
    for (const origin of ['https://p.example.com:443', 'https://p.example.com:99999', 'https://1.2.3']) {
      assert.equal(pc.valueErrors('portal.cors.allowedOrigins', [origin]), null, origin + ' passes the schema');
      const bad = await load({ portal: { cors: { allowedOrigins: ['https://mine.example.com'] } } }, { 'portal.cors.allowedOrigins': [origin] });
      assert.deepEqual(bad.keys, [], origin);
      assert.deepEqual(describeAdminConfig(bad.config).problems, [], origin);
      assert.deepEqual(bad.config.get('portal:cors:allowedOrigins'), ['https://mine.example.com']);
    }
  });

  it('[PCB4] portal.site and portal.url never both apply: the rows are taken together, whatever their order and the files', async () => {
    const problems = (c) => describeAdminConfig(c).problems;
    // From the files' site to an address outside: both rows needed, both applied.
    const away = await load({ ...SITES, portal: { site: 'admin' } }, { 'portal.site': '', 'portal.url': 'https://portal.example.com/' });
    assert.deepEqual(away.keys, ['portal.site', 'portal.url']);
    assert.equal(portalUrl(away.config), 'https://portal.example.com/');
    // From the files' address to a site: `portal.site` (first by name) needs `portal.url` emptied.
    const back = await load({ ...SITES, portal: { url: 'https://portal.example.com/' } }, { 'portal.site': 'admin', 'portal.url': '' });
    assert.deepEqual(back.keys, ['portal.site', 'portal.url']);
    assert.equal(portalUrl(back.config), 'https://admin.example.com/');
    // One row only, the files holding the other: the files stay.
    const half = await load({ ...SITES, portal: { site: 'admin' } }, { 'portal.url': 'https://portal.example.com/' });
    assert.deepEqual(half.keys, []);
    assert.match(half.notApplied.get('portal.url').detail, /both set/);
    assert.equal(portalUrl(half.config), 'https://admin.example.com/');
    // Both rows set (written through two cores): one applies, the other says why.
    const both = await load({ ...SITES }, { 'portal.site': 'admin', 'portal.url': 'https://portal.example.com/' });
    assert.deepEqual(both.keys, ['portal.site']);
    assert.match(both.notApplied.get('portal.url').detail, /both set/);
    // A pinned row is not counted.
    const pinned = await load({ ...SITES, portal: { site: 'admin' }, platform: { configStore: { localOnly: ['portal.site'] } } },
      { 'portal.site': '', 'portal.url': 'https://portal.example.com/' });
    assert.deepEqual(pinned.keys, []);
    for (const c of [away, back, half, both, pinned]) assert.deepEqual(problems(c.config), []);
  });

  it('[PCB5] a consent page needs this core\'s state key; return origins and placeholder pages a check refuses are not loaded', async () => {
    const page = 'https://account.example.com/oauth2-authorize';
    const noKey = await load({ oauth: { consentUrl: '', stateKey: '' } }, { 'oauth.consentUrl': page });
    assert.deepEqual(noKey.keys, []);
    assert.match(noKey.notApplied.get('oauth.consentUrl').detail, /oauth\.stateKey/);
    assert.equal(noKey.config.get('oauth:consentUrl'), '');
    const withKey = await load({ oauth: { consentUrl: '', stateKey: 'a-random-value-of-32-characters--' } }, { 'oauth.consentUrl': page });
    assert.equal(withKey.config.get('oauth:consentUrl'), page);
    const off = await load({ oauth: { consentUrl: page, stateKey: 'a-random-value-of-32-characters--' } }, { 'oauth.consentUrl': '' });
    assert.equal(off.config.get('oauth:consentUrl'), '', 'the empty row turns the flow off');

    const origins = await load({ access: { returnOrigins: 'mine@https://mine.example.com' } }, { 'access.returnOrigins': 'no-at-sign' });
    assert.deepEqual(origins.keys, []);
    assert.match(origins.notApplied.get('access.returnOrigins').detail, /entry is invalid/);
    assert.equal(origins.config.get('access:returnOrigins'), 'mine@https://mine.example.com');

    for (const key of ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'access.defaultAuthUrl']) {
      const bad = await load({}, { [key]: 'https://REPLACE.example.com/page' });
      assert.match(bad.notApplied.get(key).detail, /placeholder/, key);
      assert.deepEqual(bad.keys, [], key);
    }
  });

  it('[PCB9] an address no browser opens passes the schema, not the checks of its key: refused at a write, not loaded', async () => {
    const oauth = { stateKey: 'a-random-value-of-32-characters--' };
    for (const key of ['service.account', 'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'access.defaultAuthUrl', 'oauth.consentUrl', 'portal.url']) {
      for (const value of ['https://a:99999/x', 'https://[x/', 'https://%zz/']) {
        assert.equal(pc.valueErrors(key, value), null, key + ' ' + value + ' passes the schema');
        assert.equal((await pc.crossCheckProblems(fakeConfig({ oauth }), key, value)).length, 1, key + ' ' + value);
        assert.deepEqual((await load({ oauth }, { [key]: value })).keys, [], key + ' ' + value);
      }
    }
    // The consent page goes in a header as it is written.
    const page = 'https://account.example.com/';
    assert.match((await load({ oauth }, { 'oauth.consentUrl': page + '\u65e5' })).notApplied.get('oauth.consentUrl').detail, /ASCII/);
    assert.deepEqual((await load({ oauth }, { 'oauth.consentUrl': page + '%E6%97%A5' })).keys, ['oauth.consentUrl']);
  });

  it('[PCB6] readerWith: what this core would read after a change of the rows, nothing written', async () => {
    const { config, db } = await load({ ...SITES, portal: { site: 'admin' } }, { 'portal.cors.allowedOrigins': ['https://p.example.com'] });
    assert.deepEqual((await pc.readerWith(config, db)).get('portal:cors:allowedOrigins'), ['https://p.example.com']);
    const removed = await pc.readerWith(config, db, new Map([['portal.cors.allowedOrigins', undefined]]));
    assert.equal(removed.get('portal:cors:allowedOrigins'), undefined, 'the files\' value');
    const moved = await pc.readerWith(config, db, new Map([['portal.site', '']]));
    assert.equal(portalUrl(moved), null);
    assert.equal(portalUrl(config), 'https://admin.example.com/', 'the configuration is not changed');
    assert.deepEqual((await pc.listEntries(db)).map((e) => e.key), ['portal.cors.allowedOrigins']);
    // The removal of a row can take another one out: the files' site back, the address no longer applies.
    const both = await load({ ...SITES, portal: { site: 'admin' } }, { 'portal.site': '', 'portal.url': 'https://portal.example.com/' });
    assert.equal(portalUrl(both.config), 'https://portal.example.com/');
    assert.equal(portalUrl(await pc.readerWith(both.config, both.db, new Map([['portal.site', undefined]]))), 'https://admin.example.com/');
  });

  it('[PCB7] the seed copies what is set: an empty text of the files is no value', async () => {
    const db = memoryKv();
    const config = fakeConfig({ oauth: { consentUrl: '', logoHosts: ['logos.example.com'] }, portal: { site: null } });
    const out = await pc.seed(config, db, BY, ['oauth.consentUrl', 'oauth.logoHosts', 'portal.site', 'portal.url']);
    assert.deepEqual(out.written, ['oauth.logoHosts']);
    assert.deepEqual(out.skipped.map((s) => s.reason), ['no local value', 'no local value', 'no local value']);
  });

  it('[PCBA] the seed takes over what the files set, not the defaults of the release (the platform-store scope left out)', async () => {
    const db = memoryKv();
    const shipped = { 'access:logoHosts': 'default-file', 'portal:spaces': 'defaults', 'service:assets:definitions': 'service-defaults' };
    const config = {
      ...fakeConfig({ access: { logoHosts: [] }, oauth: { logoHosts: [] }, portal: { spaces: ['admin'] }, service: { assets: { definitions: 'https://assets.example.com/' } } }),
      getScopeAndValue: (path, skipScope) => ({ scope: !(Array.isArray(skipScope) && skipScope.includes('platform-store')) ? 'platform-store' : shipped[path] ?? 'override-file' })
    };
    const out = await pc.seed(config, db, BY, ['access.logoHosts', 'oauth.logoHosts', 'portal.spaces', 'service.assets.definitions']);
    assert.deepEqual(out.written, ['oauth.logoHosts'], 'a list the files set to empty is a value');
    assert.deepEqual(out.skipped.map((s) => s.reason), Array(3).fill('default value: nothing to take over'));
  });

  it('[PCB8] a store that fails part way through a seed: what was written is recorded, the keys left say why', async () => {
    const db = memoryKv();
    const config = fakeConfig({ access: { logoHosts: ['a.example.com'] }, oauth: { logoHosts: ['b.example.com'] }, service: { account: 'https://account.example.com/' } });
    const set = db.setPlatformKvIfAbsent;
    db.setPlatformKvIfAbsent = async (k, v) => {
      if (k === pc.ROW_PREFIX + 'oauth.logoHosts') throw new Error('no quorum');
      return await set(k, v);
    };
    const out = await pc.seed(config, db, BY, ['access.logoHosts', 'oauth.logoHosts', 'service.account']);
    assert.deepEqual(out.written, ['access.logoHosts']);
    assert.deepEqual(out.skipped.map((s) => [s.key, /no quorum/.test(s.reason)]), [['oauth.logoHosts', true], ['service.account', true]]);
    assert.equal(out.rev, 1, 'the revision is bumped');
    assert.deepEqual((await pc.listHistory(db))[0].changes.map((c) => c.key), ['access.logoHosts']);
    await assert.rejects(pc.seed(config, db, BY, ['oauth.logoHosts']), /no quorum/, 'nothing written: the failure is thrown');
  });
});
