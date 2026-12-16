/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');

const { Platform } = require('../../src/Platform.ts');

/**
 * Hosted-site names are reserved usernames on every core: this core's own
 * `hostedSites` keys and the `sites` advertised by any core-info row. Runs the
 * real Platform code against an in-memory PlatformDB fake.
 */

function makeConfig (values) {
  return { get: (key) => values[key] };
}

function makeFakeDb ({ coreInfos = [], dnsRecords = [], invitation = 'tok' } = {}) {
  const rows = new Map(coreInfos.map((c) => [c.id, c]));
  return {
    rows,
    dnsRecords,
    async getAllCoreInfos () { return [...rows.values()].map((r) => JSON.parse(JSON.stringify(r))); },
    async getAllDnsRecords () { return dnsRecords.map((r) => JSON.parse(JSON.stringify(r))); },
    async setCoreInfo (id, info) { rows.set(id, JSON.parse(JSON.stringify(info))); },
    async getCoreInfo (id) { return rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null; },
    // a live token keeps #checkInvitationToken off the config fallback
    async getAllInvitationTokens () { return [{ id: 'h' }]; },
    async getInvitationToken () { return { description: invitation }; }
  };
}

function makePlatform ({ config = {}, coreInfos, dnsRecords } = {}) {
  const platform = new Platform();
  const db = makeFakeDb({ coreInfos, dnsRecords });
  platform._setDependenciesForTests(db, null, makeConfig(Object.assign({ 'core:id': 'core-a' }, config)));
  return { platform, db };
}

async function assertRegistrationRefused (platform, username) {
  await assert.rejects(
    () => platform.validateRegistration(username, 'tok', { username }, null),
    (err) => err.id === 'item-already-exists' && err.data != null && err.data.username === username
  );
}

describe('[PLHS] hosted-site names are reserved usernames', () => {
  it('[PLH1] a name from this core\'s hostedSites is refused at registration and at change-username', async () => {
    // not `account`: that one is already in the reserved-words dictionary
    const { platform } = makePlatform({ config: { hostedSites: { sitehome: { static: '/srv/a' } } } });
    await assertRegistrationRefused(platform, 'sitehome');
    await assertRegistrationRefused(platform, 'SITEHOME');
    // the change-username flow asks the same question
    assert.equal(platform.isUsernameReserved('sitehome'), true);
  });

  it('[PLH2] a name advertised only by another core\'s info row is refused too', async () => {
    const { platform } = makePlatform({ coreInfos: [{ id: 'core-b', ip: '10.0.0.2', sites: ['sitedocs'] }] });
    assert.equal(platform.isUsernameReserved('sitedocs'), false, 'not known before any core-info read');
    await assertRegistrationRefused(platform, 'sitedocs');
    assert.equal(platform.isUsernameReserved('sitedocs'), true);
  });

  it('[PLH3] a site added on another core after boot is seen by refreshPlatformNames', async () => {
    const { platform, db } = makePlatform({ coreInfos: [{ id: 'core-b', ip: '10.0.0.2' }] });
    await platform.refreshPlatformNames();
    assert.equal(platform.isUsernameReserved('latesite'), false);
    db.rows.set('core-b', { id: 'core-b', ip: '10.0.0.2', sites: ['latesite'] });
    await platform.refreshPlatformNames();
    assert.equal(platform.isUsernameReserved('latesite'), true);
    // ordinary names stay free
    assert.equal(platform.isUsernameReserved('someuser'), false);
  });

  it('[PLH6] path segments the core routes itself are reserved usernames', async () => {
    const { platform } = makePlatform();
    for (const name of ['users', 'oauth2', 'previews', 'series', 'system', 'Previews']) {
      assert.equal(platform.isUsernameReserved(name), true, name);
    }
    assert.equal(platform.isUsernameReserved('preview1'), false);
  });

  it('[PLH7] core ids, static entries and runtime DNS record names are refused, case-insensitively', async () => {
    const { platform, db } = makePlatform({
      config: { 'dns:staticEntries': { Vanity: { cname: 'example.org' } } },
      coreInfos: [{ id: 'core-b', ip: '10.0.0.2' }],
      dnsRecords: [{ subdomain: 'status', records: { a: ['10.0.0.9'] } }, { subdomain: 'statuspage', records: { a: ['10.0.0.9'] } }]
    });
    for (const name of ['core-a', 'core-b', 'vanity', 'statuspage']) {
      await assertRegistrationRefused(platform, name);
      assert.equal(platform.isUsernameReserved(name.toUpperCase()), true, name);
      assert.equal(platform.isUsernameRoutingReserved(name), true, name);
    }
    // a record added after the last read is refused once the names are re-read
    db.dnsRecords.push({ subdomain: 'latedns', records: { a: ['10.0.0.9'] } });
    assert.equal(platform.isUsernameReserved('latedns'), false);
    await assertRegistrationRefused(platform, 'latedns');
    assert.equal(platform.isUsernameReserved('someuser'), false);
  });

  it('[PLH8] a refresh with a maximum age reuses a read that recent; a plain refresh always reads', async () => {
    const { platform, db } = makePlatform();
    let reads = 0;
    const read = db.getAllDnsRecords;
    db.getAllDnsRecords = async () => { reads++; return read(); };
    await platform.refreshPlatformNames();
    await platform.refreshPlatformNames(10_000);
    assert.equal(reads, 1);
    await platform.refreshPlatformNames();
    assert.equal(reads, 2);
  });

  it('[PLH4] registerSelf advertises the sorted site names and the snapshot carries them', async () => {
    const { platform, db } = makePlatform({ config: { hostedSites: { zsite: { static: '/srv/z' }, account: { proxy: 'https://e.org/' } } } });
    await platform.registerSelf();
    assert.deepEqual(db.rows.get('core-a').sites, ['account', 'zsite']);
    assert.deepEqual(platform.getPlatformConfigSnapshot().snapshot['hostedSites.names'], ['account', 'zsite']);
  });

  it('[PLH5] without hosted sites the core-info row and the snapshot are unchanged', async () => {
    const { platform, db } = makePlatform();
    await platform.registerSelf();
    assert.equal('sites' in db.rows.get('core-a'), false);
    assert.equal('hostedSites.names' in platform.getPlatformConfigSnapshot().snapshot, false);
  });

  it('[OPUR3] registerSelf advertises the static entries and the issuer label as dnsNames; another core refuses and routes them', async () => {
    const a = makePlatform({
      config: { 'dns:domain': 'example.org', 'dns:staticEntries': { 'SVC-A': { cname: 'x.example.org' } }, 'oauth:issuer': 'https://auth-a.example.org' },
    });
    await a.platform.registerSelf();
    assert.deepEqual(a.db.rows.get('core-a').dnsNames, ['auth-a', 'svc-a']);
    // Per-core names stay out of the platform-config snapshot: its hash is the one of a core without them.
    const snapshot = a.platform.getPlatformConfigSnapshot();
    assert.equal('dns.names' in snapshot.snapshot, false);
    const { platform: plain } = makePlatform({ config: { 'dns:domain': 'example.org' } });
    assert.equal(snapshot.hash, plain.getPlatformConfigSnapshot().hash);
    // Core B, configured with neither name, learns them from core A's row.
    const b = new Platform();
    b._setDependenciesForTests(a.db, null, makeConfig({ 'core:id': 'core-b', 'dns:domain': 'example.org' }));
    assert.equal(b.isNameRoutedByPlatform('auth-a'), false, 'not known before a read');
    for (const name of ['auth-a', 'svc-a']) await assertRegistrationRefused(b, name);
    assert.equal(b.isNameRoutedByPlatform('auth-a'), true);
    assert.equal(b.isNameRoutedByPlatform('SVC-A'), true);
    assert.equal(b.isUsernameReserved('auth-a'), true);
    assert.equal(b.isUsernameReserved('someuser'), false);
  });

  it('[PLH9] registerSelf advertises release, dns, the static entry names; another core knows them as static entries', async () => {
    const a = makePlatform({ config: { 'dns:domain': 'example.org', 'dns:active': true, 'dns:staticEntries': { Www: { a: ['10.0.0.1'] } } } });
    await a.platform.registerSelf();
    const row = a.db.rows.get('core-a');
    assert.deepEqual(row.staticNames, ['www']);
    assert.equal(row.dns, true);
    assert.equal(typeof row.release, 'string');
    assert.ok(row.release.length > 0);
    const b = new Platform();
    b._setDependenciesForTests(a.db, null, makeConfig({ 'core:id': 'core-b', 'dns:domain': 'example.org' }));
    await b.refreshPlatformNames();
    assert.equal(b.isStaticEntryName('www'), true);
    assert.equal(b.isStaticEntryName('core-a'), false, 'a core id is never a static entry to move');
    assert.equal(b.isStaticEntryName('other'), false);
  });

  it('[PLH11] the names the platform serves over TLS: core ids, services, hosted sites, issuer labels; not static entries nor records', async () => {
    const a = makePlatform({
      config: {
        'dns:domain': 'example.org',
        'dns:staticEntries': { www: { a: ['10.0.0.1'] } },
        'oauth:issuer': 'https://auth-a.example.org',
        hostedSites: { portal: { static: '/srv/p' } }
      }
    });
    await a.platform.registerSelf();
    a.db.dnsRecords.push({ subdomain: 'shop', records: { a: ['10.0.0.2'] } });
    const b = new Platform();
    b._setDependenciesForTests(a.db, null, makeConfig({ 'core:id': 'core-b', 'dns:domain': 'example.org' }));
    await b.refreshPlatformNames();
    for (const name of ['core-a', 'CORE-B', 'reg', 'access', 'mfa', 'portal', 'auth-a']) assert.equal(b.isPlatformTlsName(name), true, name);
    for (const name of ['www', 'shop', 'lsc', 'other']) assert.equal(b.isPlatformTlsName(name), false, name);
    assert.equal(b.isNameRoutedByPlatform('shop'), true, 'a record name is still routed by the platform');
  });

  it('[PLH10] the first core records the platform\'s domain; a core with another one reports domainMismatch', async () => {
    const kv = new Map();
    const withKv = (p) => {
      p.db.setPlatformKvIfAbsent = async (k, v) => { if (kv.has(k)) return false; kv.set(k, v); return true; };
      p.db.getPlatformKv = async (k) => kv.get(k) ?? null;
      return p;
    };
    const first = withKv(makePlatform({ config: { 'dns:domain': 'Example.org.' } }));
    await first.platform.registerSelf();
    assert.equal(first.db.rows.get('core-a').domainMismatch, false);
    assert.equal(kv.get('platform-identity/dns.domain'), JSON.stringify('example.org'));
    const other = withKv(makePlatform({ config: { 'dns:domain': 'other.org' } }));
    await other.platform.registerSelf();
    assert.equal(other.db.rows.get('core-a').domainMismatch, true, 'the core still registers');
    assert.equal(await other.platform.getRecordedPlatformDomain(), 'example.org');
    const none = withKv(makePlatform());
    await none.platform.registerSelf();
    assert.equal('domainMismatch' in none.db.rows.get('core-a'), false, 'no dns.domain: nothing to compare');
  });

  describe('[PLH12] the site names written by a process that judged the sites of the platform store or not', () => {
    const { withholdSiteNames } = require('business/src/hostedSites.ts');
    const FILES = { filesite: { static: '/srv/f' } };
    const ROW = { rowfree: { proxy: 'https://free.example.org/' }, rowheld: { proxy: 'https://held.example.org/' }, rownew: { proxy: 'https://new.example.org/' } };

    // A boiler-like reader: `get` merges the platform store's row over the files, `getLocal` reads the files.
    function withRow (row, files = FILES) {
      const values = { 'core:id': 'core-a', hostedSites: { ...files, ...row } };
      return { get: (key) => values[key], getLocal: (key) => (key === 'hostedSites' ? files : values[key]) };
    }

    // The master judged the row: `rowheld` (an account holds it) withheld, `rownew` not judged yet.
    function platformWith (config) {
      const platform = new Platform();
      const db = makeFakeDb({ coreInfos: [{ id: 'core-a', ip: '10.0.0.1', sites: ['filesite', 'rowfree'] }] });
      platform._setDependenciesForTests(db, null, config);
      return { platform, db };
    }

    afterEach(() => withholdSiteNames(null));

    it('[PLH13] not judged (an operator tool, a worker before its checks), with the row loaded: no name advertised that the row does not hold already', async () => {
      withholdSiteNames(null);
      const { platform, db } = platformWith(withRow(ROW));
      await platform.registerSelf();
      assert.deepEqual(db.rows.get('core-a').sites, ['filesite', 'rowfree'], 'rowheld (withheld by the master) and rownew (not judged) not advertised');
    });

    it('[PLH14] not judged, without the platform store\'s scope: the row\'s names stay advertised, the files\' are written', async () => {
      withholdSiteNames(null);
      const { platform, db } = platformWith(withRow({}, { ...FILES, other: { static: '/srv/o' } }));
      await platform.registerSelf();
      assert.deepEqual(db.rows.get('core-a').sites, ['filesite', 'other', 'rowfree']);
    });

    it('[PLH15] judged (the master, an API worker): its names as they are, the withheld one left out', async () => {
      withholdSiteNames(['rowheld']);
      const { platform, db } = platformWith(withRow(ROW));
      await platform.registerSelf();
      assert.deepEqual(db.rows.get('core-a').sites, ['filesite', 'rowfree', 'rownew']);
      withholdSiteNames([]);
      await platform.registerSelf();
      assert.deepEqual(db.rows.get('core-a').sites, ['filesite', 'rowfree', 'rowheld', 'rownew'], 'none withheld');
    });

    it('[PLH16] an HFS or previews worker\'s judgement, a fail-closed one included, never decides what the core advertises', async () => {
      const { withholdUnservedSiteNames } = require('business/src/platformConfig/siteSources.ts');
      const { advertisesSiteNames, isSiteNameWithheld } = require('business/src/hostedSites.ts');
      withholdSiteNames(null);
      const config = withRow(ROW);
      const withheld = await withholdUnservedSiteNames(config, async () => { throw new Error('store down'); }, { warn: () => {} });
      assert.deepEqual(withheld.sort(), ['rowfree', 'rowheld', 'rownew'], 'fail-closed: every row site withheld for the rewriter');
      assert.equal(isSiteNameWithheld('rowfree'), true);
      assert.equal(advertisesSiteNames(), false);
      const { platform, db } = platformWith(config);
      await platform.registerSelf();
      assert.deepEqual(db.rows.get('core-a').sites, ['filesite', 'rowfree'], 'the row\'s names kept: rowfree still advertised');
    });
  });

  it('[OPUR2] a core without static entries and with a derived issuer advertises no dnsNames (snapshot hash unchanged)', async () => {
    const { platform, db } = makePlatform({ config: { 'dns:domain': 'example.org' } });
    const before = platform.getPlatformConfigSnapshot().hash;
    await platform.registerSelf();
    assert.equal('dnsNames' in db.rows.get('core-a'), false);
    assert.equal('dns.names' in platform.getPlatformConfigSnapshot().snapshot, false);
    assert.equal(platform.getPlatformConfigSnapshot().hash, before);
    const { platform: issuerOutside } = makePlatform({ config: { 'dns:domain': 'example.org', 'oauth:issuer': 'https://auth.other.test' } });
    assert.equal('dns.names' in issuerOutside.getPlatformConfigSnapshot().snapshot, false);
  });
});
