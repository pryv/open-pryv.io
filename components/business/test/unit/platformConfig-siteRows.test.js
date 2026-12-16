/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSR] the hosted sites and the adapter routes held as platform rows
 * (`hostedSites`, `adapterRoutes`): what a row may hold, how it merges with
 * the files' sites and routes, where it does not apply, and how the master
 * republishes the site names.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, PLATFORM_STORE_SCOPE } = require('@pryv/boiler/src/config.ts');
const pc = require('business/src/platformConfig/index.ts');
const { SCHEMA, NOT_IN_STORE } = require('business/src/platformConfig/schema.ts');
const siteRows = require('business/src/platformConfig/siteRows.ts');
const siteSources = require('business/src/platformConfig/siteSources.ts');
const { describeAdapterRoutes, adapterRoutesInputFromConfig, parseAdapterRoutes } = require('business/src/adapterRoutes.ts');
const { parseHostedSites, hostedSiteNames, withholdSiteNames, isSiteNameWithheld } = require('business/src/hostedSites.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };
const BY = Object.freeze({ kind: 'cli', coreId: 'psr-core' });
const row = (value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

function memoryKv () {
  const rows = new Map();
  return {
    rows,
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

/** A reader of a plain tree (`a:b` paths), with `getLocal` when `local` is given. */
function reader (tree, local) {
  const at = (t) => (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), t);
  return local === undefined ? { get: at(tree) } : { get: at(tree), getLocal: at(local) };
}

const PROXY = { proxy: 'https://pages.example.com/portal/' };

describe('[PSR] hosted sites and adapter routes as platform rows', function () {
  const ok = (key, value) => pc.valueErrors(key, value) == null;
  const why = (key, value) => (pc.valueErrors(key, value) ?? []).map((e) => e.message).join('; ');

  it('[PSR1] two object rows, owner-only with a recent second factor, applied when the workers restart, merged with the files', () => {
    for (const key of ['hostedSites', 'adapterRoutes']) {
      const def = SCHEMA[key];
      assert.equal(def.appliesAt, 'restart', key);
      assert.deepEqual([def.ownerOnly, def.stepUp, def.sensitive, def.capability], [true, true, false, 'config'], key);
      assert.notEqual(def.replaces, true, key + ' merges with the files by name');
      assert.notEqual(def.early, true, key + ' needs no boot cache');
      assert.notEqual(def.perCore, true, key);
      assert.equal(typeof def.crossCheck, 'function', key);
      assert.equal(typeof def.valueCheck, 'function', key);
    }
    assert.equal(typeof SCHEMA.adapterRoutes.localCheck, 'function');
    // What stays in each core's files says why.
    assert.match(NOT_IN_STORE['hostedSites.*.proxy'], /static site .* stays in its files/);
    assert.match(NOT_IN_STORE['adapterRoutes.*.paths'], /upstream and limits stay in each core's files/);
    assert.equal(NOT_IN_STORE.hostedSites, undefined);
    assert.equal(NOT_IN_STORE.adapterRoutes, undefined);
  });

  it('[PSR2] a hosted sites row: https to a public host, the narrow headers, framing by \'self\', \'none\' or an https origin, HSTS never off', () => {
    const full = {
      portal: {
        proxy: 'https://pages.example.com/portal/',
        headers: { 'content-security-policy': "default-src 'self'", 'cache-control': 'no-store', 'permissions-policy': 'camera=()' },
        frameAncestors: ["'self'", 'https://app.example.com', 'https://app.example.com:8443'],
        hsts: 'always',
        forwardQuery: false
      },
      docs: PROXY
    };
    assert.ok(ok('hostedSites', full), why('hostedSites', full));
    const refused = {
      'a static folder': { s: { static: '/srv/site' } },
      'static next to proxy': { s: { ...PROXY, static: '/srv/site' } },
      'no proxy': { s: { headers: { 'cache-control': 'no-store' } } },
      http: { s: { proxy: 'http://pages.example.com/' } },
      'an IP address': { s: { proxy: 'https://10.0.0.5/' } },
      'a public IP address': { s: { proxy: 'https://93.184.216.34/' } },
      'an IPv6 address': { s: { proxy: 'https://[::1]/' } },
      localhost: { s: { proxy: 'https://localhost/' } },
      'one label': { s: { proxy: 'https://sidecar/' } },
      '.internal': { s: { proxy: 'https://pages.corp.internal/' } },
      '.local': { s: { proxy: 'https://printer.local/' } },
      credentials: { s: { proxy: 'https://u:p@pages.example.com/' } },
      'a query': { s: { proxy: 'https://pages.example.com/?a=1' } },
      'a fragment': { s: { proxy: 'https://pages.example.com/#x' } },
      'a header outside the list': { s: { ...PROXY, headers: { 'access-control-allow-origin': '*' } } },
      'HSTS as a header': { s: { ...PROXY, headers: { 'strict-transport-security': 'max-age=0' } } },
      'nosniff off': { s: { ...PROXY, headers: { 'x-content-type-options': 'none' } } },
      'a header in capitals': { s: { ...PROXY, headers: { 'Cache-Control': 'no-store' } } },
      'a line break in a header': { s: { ...PROXY, headers: { 'cache-control': 'a\r\nset-cookie: x=1' } } },
      'framing by any https page': { s: { ...PROXY, frameAncestors: ['https:'] } },
      'framing by a wildcard': { s: { ...PROXY, frameAncestors: ['https://*.example.com'] } },
      'framing by an http page': { s: { ...PROXY, frameAncestors: ['http://app.example.com'] } },
      'framing by a bare self': { s: { ...PROXY, frameAncestors: ['self'] } },
      '\'none\' next to another': { s: { ...PROXY, frameAncestors: ["'none'", "'self'"] } },
      'framing with a path': { s: { ...PROXY, frameAncestors: ['https://app.example.com/x'] } },
      'HSTS off': { s: { ...PROXY, hsts: 'never' } },
      'a name the distribution answers': { reg: PROXY },
      'a name in capitals': { Portal: PROXY },
      'a name of more than 63 characters': { ['a'.repeat(64)]: PROXY },
      'an unknown key': { s: { ...PROXY, root: '/x' } },
      'no site': {},
      'more than 20 sites': Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['s' + i, PROXY]))
    };
    for (const [label, value] of Object.entries(refused)) assert.ok(!ok('hostedSites', value), label);
    assert.match(why('hostedSites', { s: { proxy: 'https://10.0.0.5/' } }), /IP address/);
    assert.match(why('hostedSites', { reg: PROXY }), /answered by the distribution/);
    assert.equal(siteRows.publicHostProblem('pages.example.com'), null);
    assert.match(siteRows.publicHostProblem('db.home.arpa'), /home\.arpa/);
  });

  it('[PSR3] the cross-check runs the boot checks on the row merged with this core\'s files: a row only adds sites, a name of this core, a loop', async () => {
    const dns = { dns: { domain: 'psr.example' }, core: { id: 'psr1' }, hostedSites: { account: { static: '/srv/account' }, docs: { proxy: 'https://docs.example.org/', headers: { 'x-extra': '1' } } } };
    const r = reader(dns);
    // A new name: added next to the files' sites.
    assert.deepEqual(await pc.crossCheckProblems(r, 'hostedSites', { portal: PROXY }), []);
    const merged = pc.withCandidate(r, 'hostedSites', { portal: PROXY }).get('hostedSites');
    assert.deepEqual(Object.keys(merged).sort(), ['account', 'docs', 'portal']);
    // A row never changes a site of the files, proxy or static: refused, change it in the files.
    const proxy = await pc.crossCheckProblems(r, 'hostedSites', { portal: PROXY, docs: { proxy: 'https://docs.example.net/' } });
    assert.equal(proxy.length, 1, proxy.join('\n'));
    assert.match(proxy[0], /hostedSites\.docs: a site of this core's files \(static or proxy\): a row only adds sites, change this one in the files/);
    const collision = await pc.crossCheckProblems(r, 'hostedSites', { account: PROXY });
    assert.ok(collision.some((p) => /hostedSites\.account: a site of this core's files/.test(p)), collision.join('\n'));
    // The row in force is not "the files": a boiler-like reader, whose own values are read with getLocal.
    const withRow = reader({ ...dns, hostedSites: { ...dns.hostedSites, portal: PROXY } }, dns);
    assert.deepEqual(await pc.crossCheckProblems(withRow, 'hostedSites', { portal: { proxy: 'https://pages.example.net/' } }), [], 'a site of the row in force may change');
    assert.match((await pc.crossCheckProblems(r, 'hostedSites', { psr1: PROXY })).join(), /this core's id/);
    assert.match((await pc.crossCheckProblems(r, 'hostedSites', { loop: { proxy: 'https://reg.psr.example/' } })).join(), /points at this platform/);
    // dnsLess: a site lives under /<name>/, never an API route.
    const dnsLess = reader({ dnsLess: { isActive: true, publicUrl: 'https://core.psr.example/' } });
    assert.match((await pc.crossCheckProblems(dnsLess, 'hostedSites', { system: PROXY })).join(), /API route/);
    assert.match((await pc.crossCheckProblems(dnsLess, 'hostedSites', { me: { proxy: 'https://core.psr.example/x/' } })).join(), /loop back/);
    // Neither a domain nor dnsLess: nowhere to answer.
    assert.match((await pc.crossCheckProblems(reader({}), 'hostedSites', { portal: PROXY })).join(), /needs a hostname/);
  });

  it('[PSR4] an object row merges with the value it is applied over (as the configuration merges its scopes), unless its key replaces it', () => {
    const r = reader({ hostedSites: { a: { static: '/a' } }, hostings: { regions: { r1: { zones: {} } } } });
    assert.deepEqual(Object.keys(pc.withCandidate(r, 'hostedSites', { b: PROXY }).get('hostedSites')).sort(), ['a', 'b']);
    assert.deepEqual(pc.withCandidate(r, 'hostedSites', { b: PROXY }).get('hostedSites:a:static'), '/a');
    assert.deepEqual(pc.withCandidate(r, 'hostedSites', { b: PROXY }).get('hostedSites:b'), PROXY);
    // `hostings` replaces the files' hierarchy whole.
    const hostings = { regions: { r2: { zones: {} } } };
    assert.deepEqual(pc.withCandidate(r, 'hostings', hostings).get('hostings'), hostings);
    // A list replaces, as in the configuration.
    assert.deepEqual(pc.withCandidate(reader({ access: { trustedAuthUrls: ['https://a.example.com/'] } }), 'access.trustedAuthUrls', ['https://b.example.com/']).get('access:trustedAuthUrls'), ['https://b.example.com/']);
    // The reader given is never changed.
    const tree = { hostedSites: { a: { static: '/a' } } };
    pc.withCandidate(reader(tree), 'hostedSites', { a: { headers: { 'cache-control': 'x' } } }).get('hostedSites');
    assert.deepEqual(tree, { hostedSites: { a: { static: '/a' } } });
    // At a write the value merges with this core's own values (getLocal), not with the row in force:
    // a site the new value drops is gone, as the load will see it.
    const writing = reader({ hostedSites: { a: { static: '/a' }, old: PROXY } }, { hostedSites: { a: { static: '/a' } } });
    assert.deepEqual(Object.keys(pc.withCandidate(writing, 'hostedSites', { b: PROXY }).get('hostedSites')).sort(), ['a', 'b']);
    // `constructor` (the one Object.prototype member a site name may be) is a site like any other.
    assert.ok(ok('hostedSites', { constructor: PROXY }), why('hostedSites', { constructor: PROXY }));
    const ctor = pc.withCandidate(r, 'hostedSites', { constructor: PROXY });
    assert.deepEqual(ctor.get('hostedSites:constructor'), PROXY);
    assert.deepEqual(Object.keys(ctor.get('hostedSites')).sort(), ['a', 'constructor']);
  });

  it('[PSR5] an adapter routes row: names and paths only, the paths of the route itself', () => {
    const value = { calendar: { paths: ['/adapter/calendar/', '/.well-known/oauth-protected-resource/adapter/calendar/'] }, notes: { paths: [] } };
    assert.ok(ok('adapterRoutes', value), why('adapterRoutes', value));
    const refused = {
      'an upstream': { calendar: { paths: [], upstream: 'http://172.17.0.1:7450' } },
      'a body limit': { calendar: { paths: [], maxBodyBytes: 10 } },
      'an idle timeout': { calendar: { paths: [], idleTimeoutMs: 10 } },
      'no paths': { calendar: {} },
      'the name adapter': { adapter: { paths: [] } },
      'a path of another route': { calendar: { paths: ['/adapter/notes/'] } },
      'a path of the core': { calendar: { paths: ['/.well-known/openid-configuration/adapter/calendar/'] } },
      'a dot segment': { calendar: { paths: ['/adapter/calendar/../x/'] } },
      'an encoded character': { calendar: { paths: ['/adapter/calendar/%2e/'] } },
      'no trailing slash': { calendar: { paths: ['/adapter/calendar/x'] } },
      'no route': {},
      'more than 50 routes': Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['r' + i, { paths: [] }]))
    };
    for (const [label, v] of Object.entries(refused)) assert.ok(!ok('adapterRoutes', v), label);
    assert.match(why('adapterRoutes', { calendar: { paths: ['/adapter/notes/'] } }), /must start with \/adapter\/calendar\//);
  });

  it('[PSR6] a route the row names without an upstream in this core\'s files is not served there; a row none of whose routes has one is not applied', () => {
    const files = { adapterRoutes: { calendar: { upstream: 'http://172.17.0.1:7450' } } };
    const local = reader({}, files);
    const settings = { ignore: false, localOnly: [] };
    assert.equal(pc.rowNotApplied(local, { key: 'adapterRoutes', value: { calendar: { paths: [] }, notes: { paths: [] } } }, settings), null);
    const none = pc.rowNotApplied(local, { key: 'adapterRoutes', value: { notes: { paths: [] } } }, settings);
    assert.equal(none?.reason, 'not-applicable');
    assert.match(none.detail, /no route the row names \(notes\) has an upstream in this core's files/);
    // The merged configuration of a boiler config: the route without an upstream left out, warned.
    const merged = { adapterRoutes: { calendar: { upstream: 'http://172.17.0.1:7450', paths: ['/adapter/calendar/x/'] }, notes: { paths: [] } } };
    const config = reader(merged, files);
    const input = adapterRoutesInputFromConfig(config);
    assert.deepEqual(input.notServedHere, ['notes']);
    const report = describeAdapterRoutes(input);
    assert.deepEqual(report.problems, []);
    assert.deepEqual([...report.routes.keys()], ['calendar']);
    assert.deepEqual(report.routes.get('calendar').paths, ['/adapter/calendar/', '/adapter/calendar/x/']);
    assert.ok(report.warnings.some((w) => /adapterRoutes\.notes: named by the platform store/.test(w)));
    assert.deepEqual([...parseAdapterRoutes(config).keys()], ['calendar'], 'never a boot problem');
    // A route of the files without an upstream is still a problem.
    const broken = { adapterRoutes: { notes: { paths: [] } } };
    assert.equal(describeAdapterRoutes(adapterRoutesInputFromConfig(reader(broken, broken))).problems.length, 1);
    assert.equal(describeAdapterRoutes(adapterRoutesInputFromConfig(reader(broken))).problems.length, 1, 'a reader without getLocal leaves nothing out');
  });

  it('[PSR7] where a site comes from, decided by value: the files\' only when this core\'s own values give the very same site, fail-closed otherwise', () => {
    const topology = { dns: { domain: 'psr.example' } };
    const files = { ...topology, hostedSites: { files: { proxy: 'https://files.example.org/' }, account: { static: '/srv/account' } } };
    const merged = { ...topology, hostedSites: { ...files.hostedSites, portal: PROXY } };
    const bySource = (r) => {
      const { sites, rowOnly } = siteSources.hostedSitesBySource(r);
      return { sites: [...sites.keys()].sort(), rowOnly: [...rowOnly].sort() };
    };
    assert.deepEqual(bySource(reader(merged, files)), { sites: ['account', 'files', 'portal'], rowOnly: ['portal'] });
    // The same name with another upstream than the files' (whatever made it so): a row's, guarded.
    const changed = { ...topology, hostedSites: { ...files.hostedSites, files: { proxy: 'https://elsewhere.example.org/' } } };
    assert.deepEqual(bySource(reader(changed, files)).rowOnly, ['files']);
    // A reader without getLocal: every site counts as a row's.
    assert.deepEqual(bySource(reader(merged)).rowOnly, ['account', 'files', 'portal']);
    // A configuration with a problem throws, as parseHostedSites.
    assert.throws(() => siteSources.hostedSitesBySource(reader({ hostedSites: { a: PROXY } })), /Invalid hostedSites configuration: .*needs a hostname/);
  });

  describe('loaded into a configuration', function () {
    let dir;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psr-'));
      fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\n');
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    function boilerConfig (local) {
      fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(local ?? {}));
      return new Config().initSync({ baseConfigDir: dir }, logging);
    }

    it('[PSR8] a load merges the row with the files\' sites; on a core with a static site of the same name the row is not applied', async () => {
      const files = {
        core: { id: 'psr1' },
        dns: { domain: 'psr.example' },
        hostedSites: { account: { static: '/srv/account' } },
        adapterRoutes: { calendar: { upstream: 'http://172.17.0.1:7450' } }
      };
      const kv = memoryKv();
      kv.rows.set(pc.ROW_PREFIX + 'hostedSites', row({ portal: PROXY }));
      kv.rows.set(pc.ROW_PREFIX + 'adapterRoutes', row({ calendar: { paths: ['/adapter/calendar/x/'] }, notes: { paths: [] } }));
      kv.rows.set(pc.REV_KEY, '3');
      const config = boilerConfig(files);
      const state = await pc.loadScope(config, kv, 'psr1');
      assert.deepEqual(state.keys, ['adapterRoutes', 'hostedSites']);
      assert.deepEqual([...parseHostedSites(config).keys()].sort(), ['account', 'portal']);
      assert.deepEqual(hostedSiteNames(config).sort(), ['account', 'portal'], 'reserved and advertised');
      assert.deepEqual(config.getLocal('hostedSites'), files.hostedSites, 'the files\' value is still there');
      // What the master and the API workers serve: the row's site guarded, from the same read as the sites.
      const bySource = siteSources.hostedSitesBySource(config);
      assert.deepEqual([...bySource.sites.keys()].sort(), ['account', 'portal']);
      assert.deepEqual([...bySource.rowOnly], ['portal']);
      assert.deepEqual([...parseAdapterRoutes(config).keys()], ['calendar']);
      assert.deepEqual(parseAdapterRoutes(config).get('calendar').paths, ['/adapter/calendar/', '/adapter/calendar/x/']);

      // A core whose files hold a site under the row's name, static or proxy: not applied there, its own site stays.
      for (const own of [{ static: '/srv/portal' }, { proxy: 'https://portal.example.org/' }]) {
        const other = boilerConfig({ ...files, hostedSites: { portal: own } });
        await pc.loadScope(other, kv, 'psr1');
        assert.deepEqual(other.get('hostedSites'), { portal: own });
        const notApplied = await pc.notAppliedRows(other, kv);
        assert.match(notApplied.get('hostedSites')?.detail ?? '', /hostedSites\.portal: a site of this core's files/);
        assert.deepEqual([...siteSources.hostedSitesBySource(other).rowOnly], [], 'nothing of a row: nothing guarded');
        other.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
      }
      // A core without any upstream for the routes: the routes row is not applied.
      const bare = boilerConfig({ core: { id: 'psr2' }, dns: { domain: 'psr.example' } });
      await pc.loadScope(bare, kv, 'psr2');
      assert.equal(bare.get('adapterRoutes'), undefined);
      assert.equal((await pc.notAppliedRows(bare, kv)).get('adapterRoutes')?.reason, 'not-applicable');
      assert.deepEqual(bare.get('hostedSites'), { portal: PROXY }, 'the sites row applies there');
      config.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
    });

    it('[PSR9] after a load the master writes the core-info row again when the site names changed, once', async () => {
      const kv = memoryKv();
      const config = boilerConfig({ core: { id: 'psr1' }, dns: { domain: 'psr.example' } });
      const infos = { psr1: { id: 'psr1', sites: undefined } };
      let writes = 0;
      const platform = {
        coreId: 'psr1',
        getCoreInfo: async (id) => infos[id] ?? null,
        registerSelf: async () => {
          writes++;
          const names = hostedSiteNames(config).sort();
          infos.psr1 = { id: 'psr1', ...(names.length > 0 ? { sites: names } : {}) };
        }
      };
      const stop = siteSources.followHostedSiteNames(platform, config);
      const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
      try {
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 0, 'no site, no row change');
        kv.rows.set(pc.ROW_PREFIX + 'hostedSites', row({ portal: PROXY, docs: PROXY }));
        kv.rows.set(pc.REV_KEY, '1');
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 1);
        assert.deepEqual(infos.psr1.sites, ['docs', 'portal']);
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 1, 'unchanged: not written again');
        kv.rows.delete(pc.ROW_PREFIX + 'hostedSites');
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 2);
        assert.equal(infos.psr1.sites, undefined, 'the names are withdrawn');
        // A core removed from the platform meanwhile: nothing written.
        delete infos.psr1;
        kv.rows.set(pc.ROW_PREFIX + 'hostedSites', row({ portal: PROXY }));
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 2);
      } finally {
        stop();
        config.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
      }
    });

    it('[PSR10] a load that lands while the master writes the core-info row runs the check once more; a name its checks withhold is not advertised', async () => {
      const kv = memoryKv();
      const config = boilerConfig({ core: { id: 'psr1' }, dns: { domain: 'psr.example' } });
      const infos = { psr1: { id: 'psr1' } };
      let writes = 0;
      let gate = null;
      const platform = {
        coreId: 'psr1',
        getCoreInfo: async (id) => infos[id] ?? null,
        registerSelf: async () => {
          writes++;
          // Reads the names, then the write takes a while: a load lands in between.
          const names = hostedSiteNames(config).sort();
          if (gate != null) await gate;
          infos.psr1 = { id: 'psr1', ...(names.length > 0 ? { sites: names } : {}) };
        }
      };
      let withheld = [];
      const stop = siteSources.followHostedSiteNames(platform, config, { withheld: async () => withheld });
      const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
      try {
        let release;
        gate = new Promise((resolve) => { release = resolve; });
        kv.rows.set(pc.ROW_PREFIX + 'hostedSites', row({ portal: PROXY }));
        kv.rows.set(pc.REV_KEY, '1');
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.equal(writes, 1, 'the first write waits');
        kv.rows.set(pc.ROW_PREFIX + 'hostedSites', row({ portal: PROXY, docs: PROXY }));
        kv.rows.set(pc.REV_KEY, '2');
        await pc.loadScope(config, kv, 'psr1');
        gate = null;
        release();
        await settle();
        assert.equal(writes, 2, 'checked once more after the first write');
        assert.deepEqual(infos.psr1.sites, ['docs', 'portal']);
        // A row site its checks do not serve here (an account holds the name): withheld, not advertised.
        withheld = ['docs'];
        await pc.loadScope(config, kv, 'psr1');
        await settle();
        assert.deepEqual(infos.psr1.sites, ['portal']);
        assert.deepEqual(hostedSiteNames(config), ['portal']);
        assert.equal(isSiteNameWithheld('docs'), true);
      } finally {
        stop();
        withholdSiteNames(null);
        config.replaceScopeConfig(PLATFORM_STORE_SCOPE, {});
      }
    });
  });

  describe('[PSR12] the HFS and previews workers withhold what the API workers withhold', () => {
    const { ignoredUsernameSubdomains } = require('business/src/usernameSubdomains.ts');
    const files = { filesite: { static: '/srv/files' } };
    const tree = { core: { id: 'psr1' }, dns: { domain: 'psr.example' }, hostedSites: { ...files, psrheld: PROXY, psrfree: PROXY } };
    const local = { core: { id: 'psr1' }, dns: { domain: 'psr.example' }, hostedSites: files };
    const users = { usernameExistsOnPlatform: async (name) => name === 'psrheld' };
    const cores = { getAllCoreInfos: async () => [{ id: 'psr1' }] };

    afterEach(() => withholdSiteNames(null));

    it('[PSR13] a row site whose name an account holds is withheld: the username-rewriters give its host back to the account', async () => {
      withholdSiteNames(null);
      const config = reader(tree, local);
      assert.ok(ignoredUsernameSubdomains(config).includes('psrheld'), 'before the judgement the host is the site\'s');
      const withheld = await siteSources.withholdUnservedSiteNames(config, async () => ({ usersRepository: users, platform: cores }), logging.getLogger());
      assert.deepEqual(withheld, ['psrheld']);
      assert.equal(isSiteNameWithheld('psrheld'), true);
      const ignored = ignoredUsernameSubdomains(config);
      assert.ok(!ignored.includes('psrheld'), 'the account\'s host');
      assert.ok(ignored.includes('psrfree') && ignored.includes('filesite'), 'the sites served stay apart');
    });

    it('[PSR14] fails closed toward the account: checks that cannot run withhold every site a row gives, never a files\' site', async () => {
      withholdSiteNames(null);
      const config = reader(tree, local);
      const warnings = [];
      const withheld = await siteSources.withholdUnservedSiteNames(config, async () => { throw new Error('store down'); }, { warn: (m) => warnings.push(m) });
      assert.deepEqual(withheld.sort(), ['psrfree', 'psrheld']);
      assert.equal(warnings.length, 1);
      assert.deepEqual(ignoredUsernameSubdomains(config).filter((n) => n.startsWith('psr') || n === 'filesite'), ['psr1', 'filesite']);
    });

    it('[PSR15] no site of the platform store: nothing looked up, nothing withheld; this judgement never decides what the core advertises', async () => {
      withholdSiteNames(null);
      let called = false;
      const withheld = await siteSources.withholdUnservedSiteNames(reader(local, local), async () => { called = true; return { usersRepository: users, platform: cores }; }, logging.getLogger());
      assert.deepEqual(withheld, []);
      assert.equal(called, false);
      assert.equal(require('business/src/hostedSites.ts').advertisesSiteNames(), false);
    });
  });
});
