/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DNSZ] The DNS zone in the platform store, through the administrator
 * routes: the bare domain's row (`@`) and the adoption of a static entry
 * held by `dns:zone` (owner only), MX and CAA on any name for `dns:write`,
 * the guards (a core of an earlier release, a CAA set that stops the
 * certificate renewal, an NS set delegating the zone away, an MX on a
 * CNAME), the zone view and its refresh, the audit of the bare domain's
 * values, `/reg/records` with `@`, and the core-info row's `release`,
 * `dns` and `domainMismatch`.
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const { PLATFORM_IDENTITY_DOMAIN_KEY } = require('platform/src/Platform.ts');
const { EventEmitter } = require('node:events');
const { readDnsZone, zoneRequestHandler, forgetLocalZone } = require('api-server/src/methods/helpers/dnsZone.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const MIN = 60 * 1000;
const DNS = '/system/admin/dns/records';
const ZONE = '/system/admin/dns/zone';
const REFRESH = '/system/admin/dns/refresh';
const DOMAIN = 'dnsz.test';
const LE_CAA = [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }];
const OTHER_CAA = [{ flags: 0, tag: 'issue', value: 'pki.example.net' }];

describe('[DNSZ] administration: the DNS zone in the platform store', function () {
  this.timeout(60000);

  let db, adminKey, coreId, platform, config;
  let coreInfos = null;
  let ownStub = false;
  let originalCoreInfos;

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.invitations.list')) await require('api-server/src/methods/systemAdminOps.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = await require('platform').getPlatform();
    coreId = platform.coreId;
    // The core-info rows the guards read: this core of this release, running a DNS server.
    ownStub = Object.hasOwn(platform, 'getAllCoreInfos');
    originalCoreInfos = platform.getAllCoreInfos;
    platform.getAllCoreInfos = async () => coreInfos ?? await originalCoreInfos.call(platform);
    await reset();
  });

  async function reset () {
    forgetLocalZone();
    coreInfos = [{ id: coreId, ip: '192.0.2.10', dns: true, release: 'test' }];
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (const { subdomain } of await db.getAllDnsRecords()) if (subdomain === '@' || subdomain.startsWith('dnsz-')) await db.deleteDnsRecord(subdomain);
  }

  afterEach(reset);
  after(async () => {
    await reset();
    if (ownStub) platform.getAllCoreInfos = originalCoreInfos;
    else delete platform.getAllCoreInfos;
  });

  async function session (role = 'owner', scope = 'platform', mfaAgo = 0) {
    const userId = 'dnsz' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now() - mfaAgo, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }

  const inDomain = (fn) => withInjectedConfig({ dns: { domain: DOMAIN } }, fn);

  it('[DNSZ1] routes and permission: the zone and its refresh are reads; dns:zone is the owner\'s, platform-only', () => {
    const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
    const lists = require('audit/src/apiMethods/adminOps.ts');
    const { ALL_METHODS_MAP } = require('audit/src/ApiMethods.ts');
    const { PERMISSIONS, OWNER_ONLY_PERMISSIONS, PLATFORM_ONLY_WRITES } = require('business/src/admin/permissions.ts');
    const ours = SYSTEM_ROUTES.filter((e) => /^\/system\/admin\/dns\/(zone|refresh)$/.test(e.path));
    assert.deepEqual(ours.map((e) => e.method + ' ' + e.path + ' ' + e.rule.permission).sort(),
      ['GET /system/admin/dns/zone dns:read', 'POST /system/admin/dns/refresh dns:read']);
    for (const e of ours) {
      assert.notEqual(e.rule.breakGlass, true);
      assert.equal(ALL_METHODS_MAP[e.methodId], true, e.methodId);
      assert.ok(lists.notAudited.includes(e.methodId), e.methodId);
    }
    assert.ok(PERMISSIONS.includes('dns:zone'));
    assert.ok(OWNER_ONLY_PERMISSIONS.has('dns:zone'));
    assert.ok(PLATFORM_ONLY_WRITES.has('dns:zone'));
    for (const role of roles.ROLES) assert.equal(roles.ROLE_PERMISSIONS[role].includes('dns:zone'), role === 'owner', role);
  });

  it('[DNSZ2] the bare domain: the owner writes and removes it, an operator neither; the zone shows its source', async () => {
    const owner = await session();
    const operator = await session('operator');
    const apex = { mx: [{ priority: 0, exchange: 'mail.example.net' }], caa: LE_CAA, txt: ['v=spf1 -all'] };
    const refused = await coreRequest.post(DNS).set('authorization', operator).send({ subdomain: '@', records: apex });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'dns:zone');
    assert.equal(await platform.getDnsRecord('@'), null);

    const set = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: apex });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const stored = await platform.getDnsRecord('@');
    assert.deepEqual({ ...stored, updatedAt: undefined }, { ...apex, updatedAt: undefined });
    assert.ok(stored.updatedAt > Date.now() - MIN, 'the time of the write (the SOA serial)');

    const zone = await coreRequest.get(ZONE).set('authorization', await session('viewer'));
    assert.equal(zone.status, 200, JSON.stringify(zone.body));
    assert.deepEqual(zone.body.zone.apex.mx, { value: apex.mx, source: 'store' });
    assert.deepEqual(zone.body.zone.apex.txt, { value: apex.txt, source: 'store' });
    assert.equal(zone.body.zone.apex.soa.source, 'generated');
    assert.equal(zone.body.zone.apex.soa.value.serial, Math.floor(stored.updatedAt / 1000));

    // An operator keeps the ordinary records, MX and CAA on a name included.
    const sub = await coreRequest.post(DNS).set('authorization', operator).send({ subdomain: 'dnsz-mail', records: { mx: [{ priority: 10, exchange: 'mx.example.net' }], caa: OTHER_CAA } });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));

    assert.equal((await coreRequest.delete(DNS + '/@').set('authorization', operator)).status, 403);
    assert.notEqual(await platform.getDnsRecord('@'), null);
    const del = await coreRequest.delete(DNS + '/@').set('authorization', owner);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(await platform.getDnsRecord('@'), null);
  });

  it('[DNSZ3] the bare domain needs a recent second factor; a grant scoped to this core gives no dns:zone', async () => {
    const stale = await session('owner', 'platform', 60 * MIN);
    const res = await coreRequest.post(DNS).set('authorization', stale).send({ subdomain: '@', records: { mx: [] } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error.data.stepUp, true);
    const local = await session('owner', 'core:' + coreId);
    assert.equal((await coreRequest.post(DNS).set('authorization', local).send({ subdomain: '@', records: { mx: [] } })).status, 404, 'dns:write is platform-only');
    assert.equal(await platform.getDnsRecord('@'), null);
  });

  it('[DNSZ4] a core of an earlier release listed (no `release`): the bare domain, MX and CAA answer 409 dns-cores-not-ready, other records pass', async () => {
    coreInfos = [{ id: coreId, ip: '192.0.2.10', dns: true, release: 'test' }, { id: 'dnsz-old-core', ip: '192.0.2.11' }];
    const owner = await session();
    for (const [subdomain, records] of [['@', { txt: ['x'] }], ['dnsz-m', { mx: [{ priority: 10, exchange: 'mx.example.net' }] }], ['dnsz-c', { caa: LE_CAA }]]) {
      const res = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain, records });
      assert.equal(res.status, 409, subdomain + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'dns-cores-not-ready');
      assert.deepEqual(res.body.error.data.cores, ['dnsz-old-core']);
      assert.equal(await platform.getDnsRecord(subdomain), null);
    }
    const legacy = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: '@', records: { txt: ['x'] } });
    assert.equal(legacy.status, 409, JSON.stringify(legacy.body));
    assert.equal(legacy.body.error.id, 'dns-cores-not-ready');
    assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-a', records: { a: ['192.0.2.20'] } })).status, 200);
    const zone = await coreRequest.get(ZONE).set('authorization', owner);
    assert.deepEqual(zone.body.zone.coresNotReady, ['dnsz-old-core']);
  });

  it('[DNSZ5] a CAA set that stops Let\'s Encrypt is refused while the platform renews with it, unless acknowledged', async () => {
    const owner = await session();
    await withInjectedConfig({ letsEncrypt: { enabled: true } }, async () => {
      const res = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: OTHER_CAA } });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'dns-caa-blocks-certificates');
      assert.equal(await platform.getDnsRecord('@'), null);
      const wild = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [...LE_CAA, { flags: 0, tag: 'issuewild', value: ';' }] } });
      assert.equal(wild.status, 409, 'no wildcard certificate either: ' + JSON.stringify(wild.body));
      assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [...OTHER_CAA, ...LE_CAA] } })).status, 200);
      const acked = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: OTHER_CAA }, acknowledge: ['caa-blocks-certificates'] });
      assert.equal(acked.status, 200, JSON.stringify(acked.body));
      // A name the platform does not serve over TLS itself: its certificates are not the platform's. The same write twice, the same answer.
      for (let i = 0; i < 2; i++) {
        const ext = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-ext', records: { caa: OTHER_CAA } });
        assert.equal(ext.status, 200, 'write ' + i + ': ' + JSON.stringify(ext.body));
      }
      assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: OTHER_CAA }, acknowledge: 'yes' })).status, 400);
      const typo = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: OTHER_CAA }, acknowledge: ['caa-blocks-certificate'] });
      assert.equal(typo.status, 400, 'an unknown acknowledgement name: ' + JSON.stringify(typo.body));
      // The stored set unchanged (already acknowledged): another type of the row is written without asking again.
      const keep = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [...OTHER_CAA].reverse(), mx: [{ priority: 10, exchange: 'mx.example.net' }] } });
      assert.equal(keep.status, 200, JSON.stringify(keep.body));
      const change = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [{ flags: 128, tag: 'issue', value: 'pki.example.net' }] } });
      assert.equal(change.status, 409, 'a changed set is asked again: ' + JSON.stringify(change.body));
      // A name the platform serves over TLS (a core's own name, through the admin key): guarded, and not asked again once stored.
      try {
        const core = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: coreId, records: { a: ['192.0.2.10'], caa: OTHER_CAA } });
        assert.equal(core.status, 409, JSON.stringify(core.body));
        assert.equal(core.body.error.id, 'dns-caa-blocks-certificates');
        assert.equal((await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: coreId, records: { a: ['192.0.2.10'], caa: OTHER_CAA }, acknowledge: ['caa-blocks-certificates'] })).status, 200);
        assert.equal((await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: coreId, records: { a: ['192.0.2.10'], caa: OTHER_CAA } })).status, 200);
      } finally {
        await db.deleteDnsRecord(coreId);
        await platform.refreshPlatformNames();
      }
    });
    await withInjectedConfig({ letsEncrypt: { enabled: true, directoryUrl: 'https://acme.pki.example.net/directory' } }, async () => {
      const res = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [{ flags: 0, tag: 'issue', value: 'acme.pki.example.net' }] } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.warnings.length, 1, 'another ACME directory: a warning only');
    });
    // Certificates not renewed by the platform: no guard.
    assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [{ flags: 0, tag: 'issue', value: ';' }] } })).status, 200);
  });

  it('[DNSZ19] a CAA pin (accounturi) of another ACME account than the stored one of the directory in use is refused, naming both; the account-change procedure passes', async () => {
    const owner = await session();
    const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
    const acct = (n) => 'https://acme-v02.api.letsencrypt.org/acme/acct/' + n;
    const pin = (n, tag = 'issue') => ({ flags: 0, tag, value: 'letsencrypt.org; accounturi=' + acct(n) });
    const storeAccount = (n) => db.setAcmeAccount({ directories: { [PROD]: { accountKey: 'sealed', accountUrl: acct(n), email: null } } });
    const before = await db.getAcmeAccount();
    const write = (caa) => coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa } });
    try {
      await withInjectedConfig({ letsEncrypt: { enabled: true } }, async () => {
        await storeAccount(111);
        const other = await write([pin(222), pin(222, 'issuewild')]);
        assert.equal(other.status, 409, JSON.stringify(other.body));
        assert.equal(other.body.error.id, 'dns-caa-blocks-certificates');
        assert.match(other.body.error.message, new RegExp('only for the ACME account\\(s\\) ' + acct(222).replace(/[./]/g, '\\$&') + ' .*with the account ' + acct(111).replace(/[./]/g, '\\$&')));
        assert.deepEqual(other.body.error.data, { subdomain: '@', pinned: [acct(222)], accounts: [acct(111)] });
        const wildOnly = await write([pin(111), pin(222, 'issuewild')]);
        assert.equal(wildOnly.status, 409, 'the wildcard pinned to another account: ' + JSON.stringify(wildOnly.body));
        const empty = await write([{ flags: 0, tag: 'issue', value: 'letsencrypt.org; accounturi=' }]);
        assert.equal(empty.status, 409, 'an empty pin: ' + JSON.stringify(empty.body));
        assert.match(empty.body.error.message, /a record with an empty accounturi, or with more than one, allows no account/);
        assert.equal((await write([pin(111), pin(111, 'issuewild')])).status, 200, 'the stored account pinned');
        assert.equal((await write([pin(222), pin(222, 'issuewild')])).status === 409, true, 'a changed set is judged again');

        // The account change: after `drop --account` no account is stored (not known: the CA name alone is judged).
        await db.deletePlatformKv('tls-acme-account');
        assert.equal((await write([pin(111), pin(111, 'issuewild'), { flags: 0, tag: 'iodef', value: 'mailto:ops@example.net' }])).status, 200, 'no stored account: the pin is not judged');
        // The first issuance registered the new account (it failed on the former pin): the new pin beside the former one, then alone.
        await storeAccount(333);
        assert.equal((await write([pin(111), pin(333), pin(111, 'issuewild'), pin(333, 'issuewild')])).status, 200, 'the new account beside the former one');
        assert.equal((await write([pin(333), pin(333, 'issuewild')])).status, 200, 'the new account alone');
        assert.equal((await write([pin(111), pin(111, 'issuewild')])).status, 409, 'back to the former account only: refused');
        // Acknowledged: written anyway.
        const acked = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: [pin(111)] }, acknowledge: ['caa-blocks-certificates'] });
        assert.equal(acked.status, 200, JSON.stringify(acked.body));
      });
    } finally {
      if (before != null) await db.setAcmeAccount(before);
      else await db.deletePlatformKv('tls-acme-account');
    }
  });

  it('[DNSZ6] an NS set that no DNS core answers is refused (would-lock-out) unless acknowledged', async () => {
    const owner = await session();
    await inDomain(async () => {
      const away = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { ns: ['ns1.example.org'] } });
      assert.equal(away.status, 409, JSON.stringify(away.body));
      assert.equal(away.body.error.id, 'would-lock-out');
      assert.equal(await platform.getDnsRecord('@'), null);
      // The core's own name, or a record pointing at a DNS core.
      assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { ns: [coreId + '.' + DOMAIN] } })).status, 200);
      await platform.setDnsRecord('dnsz-ns1', { a: ['192.0.2.10'] });
      assert.equal((await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { ns: ['dnsz-ns1.' + DOMAIN, 'ns1.example.org'] } })).status, 200);
      const acked = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { ns: ['ns1.example.org'] }, acknowledge: ['ns-delegates-away'] });
      assert.equal(acked.status, 200, JSON.stringify(acked.body));
      const zone = await coreRequest.get(ZONE).set('authorization', owner);
      assert.deepEqual(zone.body.zone.apex.ns, { value: ['ns1.example.org'], source: 'store' });
    });
  });

  it('[DNSZ7] a static entry of the files is moved to the store by the owner only; the other platform names stay refused', async () => {
    const owner = await session();
    const operator = await session('operator');
    await withInjectedConfig({ dns: { domain: DOMAIN, staticEntries: { 'dnsz-static': { a: ['192.0.2.30'] } } } }, async () => {
      await platform.refreshPlatformNames();
      const refused = await coreRequest.post(DNS).set('authorization', operator).send({ subdomain: 'dnsz-static', records: { a: ['192.0.2.30'] } });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'dns:zone');
      const adopted = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-static', records: { a: ['192.0.2.30'] } });
      assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
      assert.equal(adopted.body.adopted, true);
      assert.deepEqual(await platform.getDnsRecord('dnsz-static'), { a: ['192.0.2.30'] });
      const zone = await coreRequest.get(ZONE).set('authorization', owner);
      assert.deepEqual(zone.body.zone.staticEntries.find((e) => e.subdomain === 'dnsz-static').inStore, 'same');
      for (const name of [coreId, 'reg']) {
        const res = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: name, records: { a: ['192.0.2.31'] } });
        assert.equal(res.status, 409, name + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'dns-name-reserved');
      }
    });
    await platform.refreshPlatformNames();
  });

  it('[DNSZ8] an MX exchange under the platform\'s domain whose record is a CNAME is refused', async () => {
    const owner = await session();
    await inDomain(async () => {
      await platform.setDnsRecord('dnsz-alias', { cname: 'elsewhere.example.net' });
      const res = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-m', records: { mx: [{ priority: 10, exchange: 'dnsz-alias.' + DOMAIN }] } });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error.message, /CNAME/);
      const cnameAndMx = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-m', records: { cname: 'x.example.net', mx: [{ priority: 10, exchange: 'mx.example.net' }] } });
      assert.equal(cnameAndMx.status, 400, JSON.stringify(cnameAndMx.body));
    });
  });

  it('[DNSZ9] the zone and its refresh: what this core serves, a digest that follows the store, one reload per second', async () => {
    const auth = await session('viewer');
    const first = await coreRequest.post(REFRESH).set('authorization', auth);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.headers['cache-control'], 'no-store');
    const z = first.body.zone;
    assert.deepEqual(Object.keys(z).sort(), ['apex', 'coresNotReady', 'digest', 'dnsServer', 'domain', 'domainMismatch', 'generated', 'loadedAt', 'noAnswer', 'recordedDomain', 'refreshed', 'staticEntries']);
    assert.deepEqual(Object.keys(z.apex).sort(), ['a', 'aaaa', 'caa', 'mx', 'ns', 'soa', 'txt']);
    assert.equal(z.dnsServer, false, 'no DNS server in a test process: computed from the store');
    assert.equal(z.noAnswer, false);
    assert.match(z.digest, /^[0-9a-f]{64}$/);
    const again = await coreRequest.post(REFRESH).set('authorization', auth);
    assert.equal(again.body.zone.refreshed, false, 'within a second: the last reload answers');
    await platform.setDnsRecord('dnsz-digest', { a: ['192.0.2.40'] });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const after = await coreRequest.post(REFRESH).set('authorization', auth);
    assert.equal(after.body.zone.refreshed, true);
    assert.notEqual(after.body.zone.digest, z.digest);
    assert.equal((await coreRequest.get(ZONE).set('authorization', auth)).body.zone.digest, after.body.zone.digest);
    assert.equal((await coreRequest.get(ZONE).set('authorization', await session('support'))).status, 404, 'no dns:read');
  });

  it('[DNSZ10] the platform trail keeps the bare domain\'s values before and after; other names their record kinds only', async function () {
    if (config.get('audit:active') !== true) return this.skip();
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      if (String(context.methodId).startsWith('system.dnsRecords.')) records.push({ methodId: context.methodId, record: context.auditIntegrityPayload });
      return await valid.call(this, context, result);
    };
    const owner = await session();
    try {
      await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { mx: [{ priority: 10, exchange: 'one.example.net' }], updatedAt: 5 } });
      await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { mx: [{ priority: 20, exchange: 'two.example.net' }] } });
      await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-plain', records: { a: ['192.0.2.50'] } });
      // A guard passed knowingly, and a static entry moved to the store: both in the record.
      await withInjectedConfig({ letsEncrypt: { enabled: true } }, async () => {
        await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: { caa: OTHER_CAA }, acknowledge: ['caa-blocks-certificates'] });
      });
      await withInjectedConfig({ dns: { domain: DOMAIN, staticEntries: { 'dnsz-adopt': { a: ['192.0.2.51'] } } } }, async () => {
        await platform.refreshPlatformNames();
        await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-adopt', records: { a: ['192.0.2.51'] } });
      });
      await platform.refreshPlatformNames();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      audit.validApiCall = valid;
    }
    assert.equal(records.length, 5, JSON.stringify(records));
    assert.deepEqual(records[0].record.diff, { before: null, after: { mx: [{ priority: 10, exchange: 'one.example.net' }] } }, 'a client\'s updatedAt is not recorded');
    assert.ok((await platform.getDnsRecord('@')).updatedAt > Date.now() - MIN, 'the server stamps the time of the write');
    assert.deepEqual(records[1].record.diff.before.mx, [{ priority: 10, exchange: 'one.example.net' }]);
    assert.deepEqual(records[1].record.diff.after, { mx: [{ priority: 20, exchange: 'two.example.net' }] });
    assert.deepEqual(records[2].record.diff, { recordTypes: ['a'] });
    assert.ok(!JSON.stringify(records[2].record).includes('192.0.2.50'));
    assert.deepEqual(records[3].record.diff.acknowledged, ['caa-blocks-certificates']);
    assert.deepEqual(records[3].record.diff.after, { caa: OTHER_CAA });
    assert.deepEqual(records[4].record.diff, { recordTypes: ['a'], adopted: true });
  });

  it('[DNSZ13] the second factor: adopting a static entry and removing the bare domain ask a recent one', async () => {
    const stale = await session('owner', 'platform', 60 * MIN);
    await withInjectedConfig({ dns: { domain: DOMAIN, staticEntries: { 'dnsz-static2': { a: ['192.0.2.32'] } } } }, async () => {
      await platform.refreshPlatformNames();
      const res = await coreRequest.post(DNS).set('authorization', stale).send({ subdomain: 'dnsz-static2', records: { a: ['192.0.2.32'] } });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error.data.stepUp, true);
      assert.equal(await platform.getDnsRecord('dnsz-static2'), null);
    });
    await platform.refreshPlatformNames();
    await platform.setDnsRecord('@', { mx: [{ priority: 10, exchange: 'mx.example.net' }], updatedAt: Date.now() });
    const del = await coreRequest.delete(DNS + '/@').set('authorization', stale);
    assert.equal(del.status, 403, JSON.stringify(del.body));
    assert.equal(del.body.error.data.stepUp, true);
    assert.notEqual(await platform.getDnsRecord('@'), null);
  });

  it('[DNSZ14] an operator cannot reach the bare domain under another spelling (`@.`, `%40`)', async () => {
    const operator = await session('operator');
    await platform.setDnsRecord('@', { mx: [{ priority: 10, exchange: 'mx.example.net' }], updatedAt: Date.now() });
    for (const subdomain of ['@.', '%40', '@@', ' @']) {
      const res = await coreRequest.post(DNS).set('authorization', operator).send({ subdomain, records: { mx: [{ priority: 10, exchange: 'evil.example.net' }] } });
      assert.equal(res.status, 400, subdomain + ': ' + JSON.stringify(res.body));
    }
    assert.equal((await coreRequest.delete(DNS + '/@.').set('authorization', operator)).status, 404);
    const encoded = await coreRequest.delete(DNS + '/%40').set('authorization', operator);
    assert.equal(encoded.status, 403, 'decoded to the bare domain: dns:zone: ' + JSON.stringify(encoded.body));
    assert.deepEqual((await platform.getDnsRecord('@')).mx, [{ priority: 10, exchange: 'mx.example.net' }]);
  });

  it('[DNSZ15] /reg/records with the bare domain: refused under lockdown of dns and under a break-glass admin key', async () => {
    const body = { subdomain: '@', records: { txt: ['dnsz15'] } };
    await withInjectedConfig({ admin: { lockdown: { capabilities: { dns: 'readonly' } } } }, async () => {
      assert.equal((await coreRequest.post('/reg/records').set('authorization', adminKey).send(body)).status, 403);
      assert.equal((await coreRequest.delete('/reg/records/@').set('authorization', adminKey)).status, 403);
    });
    await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
      assert.equal((await coreRequest.post('/reg/records').set('authorization', adminKey).send(body)).status, 404);
    });
    assert.equal(await platform.getDnsRecord('@'), null);
    // An empty MX or CAA list is "none" at the bare domain only.
    const empty = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: 'dnsz-empty', records: { mx: [] } });
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
  });

  it('[DNSZ18] the gitops lockdown profile refuses the acts of dns:zone on both routes, ordinary records stay writable', async () => {
    const fs = require('node:fs');
    const yaml = require('js-yaml');
    const gitops = yaml.load(fs.readFileSync(new URL('../../../config/lockdown-profiles/gitops.yml', import.meta.url), 'utf8')).admin.lockdown;
    assert.deepEqual(gitops.permissions, { refused: ['dns:zone', 'cores:availability'] });
    const owner = await session();
    const operator = await session('operator');
    const refusedAsLocked = (res, what) => {
      assert.equal(res.status, 403, what + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'admin-lockdown-permission', what);
      assert.deepEqual(res.body.error.data, { permission: 'dns:zone' }, what);
    };
    const apex = { txt: ['dnsz18'] };
    const issuerLabel = 'dnsz-auth18';
    await platform.setDnsRecord('@', { mx: [{ priority: 10, exchange: 'mx.example.net' }], updatedAt: Date.now() });
    await withInjectedConfig({ admin: { lockdown: gitops }, oauth: { issuer: 'https://' + issuerLabel + '.' + DOMAIN }, dns: { domain: DOMAIN, staticEntries: { 'dnsz-static18': { a: ['192.0.2.33'] }, 'dnsz-static18k': { a: ['192.0.2.34'] } } } }, async () => {
      await platform.refreshPlatformNames();
      // dns:write without dns:zone: the permission's refusal comes first, not the lockdown's.
      for (const res of [await coreRequest.post(DNS).set('authorization', operator).send({ subdomain: '@', records: apex }), await coreRequest.delete(DNS + '/@').set('authorization', operator)]) {
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.notEqual(res.body.error.id, 'admin-lockdown-permission');
        assert.equal(res.body.error.data.permission, 'dns:zone');
      }
      // An administrator session holding dns:zone (the owner's).
      refusedAsLocked(await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: '@', records: apex }), 'session: @ set');
      refusedAsLocked(await coreRequest.delete(DNS + '/@').set('authorization', owner), 'session: @ delete');
      refusedAsLocked(await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-static18', records: { a: ['192.0.2.33'] } }), 'session: adoption');
      const plain = await coreRequest.post(DNS).set('authorization', owner).send({ subdomain: 'dnsz-plain18', records: { a: ['192.0.2.35'] } });
      assert.equal(plain.status, 200, JSON.stringify(plain.body));
      assert.equal((await coreRequest.delete(DNS + '/dnsz-plain18').set('authorization', owner)).status, 200);
      // The admin key on /reg/records.
      refusedAsLocked(await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: '@', records: apex }), 'key: @ set');
      refusedAsLocked(await coreRequest.delete('/reg/records/@').set('authorization', adminKey), 'key: @ delete');
      refusedAsLocked(await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: 'dnsz-static18k', records: { a: ['192.0.2.34'] } }), 'key: adoption');
      // A new row under a name the platform answers itself (the DNS server would serve it first).
      refusedAsLocked(await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: coreId, records: { a: ['203.0.113.9'] } }), 'key: core id');
      refusedAsLocked(await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: issuerLabel, records: { a: ['203.0.113.9'] } }), 'key: issuer label');
      // A row already in the store stays editable.
      await platform.setDnsRecord(issuerLabel, { a: ['192.0.2.37'] });
      const existing = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: issuerLabel, records: { a: ['192.0.2.38'] } });
      assert.equal(existing.status, 200, JSON.stringify(existing.body));
      assert.deepEqual((await platform.getDnsRecord(issuerLabel)).a, ['192.0.2.38']);
      await platform.deleteDnsRecord(issuerLabel);
      const plainKey = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: 'dnsz-plain18k', records: { a: ['192.0.2.36'] } });
      assert.equal(plainKey.status, 200, JSON.stringify(plainKey.body));
      assert.equal((await coreRequest.delete('/reg/records/dnsz-plain18k').set('authorization', adminKey)).status, 200);
      // The portal context says so.
      const ctx = await coreRequest.get('/system/admin/portal/context').set('authorization', owner);
      assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
      assert.deepEqual(ctx.body.portalContext.lockdown.permissions, { refused: ['cores:availability', 'dns:zone'] });
    });
    await platform.refreshPlatformNames();
    assert.deepEqual((await platform.getDnsRecord('@')).mx, [{ priority: 10, exchange: 'mx.example.net' }], 'the bare domain unchanged');
    for (const name of ['dnsz-static18', 'dnsz-static18k', 'dnsz-plain18', 'dnsz-plain18k', coreId]) assert.equal(await platform.getDnsRecord(name), null, name);
  });

  it('[DNSZ16] the zone through the master: its DNS server answers, says it runs none, or stays silent', async () => {
    const store = {
      async getAllDnsRecords () { return [{ subdomain: 'www', records: { a: ['192.0.2.70'] } }]; },
      async getAllCoreInfos () { return []; },
      async getCoreInfo () { return null; },
      async getUserCore () { return null; }
    };
    const settings = { 'dns:domain': DOMAIN, 'dns:active': true, 'core:id': 'dnsz-core' };
    const fakeConfig = { get: (k) => settings[k] };
    const zone = { domain: DOMAIN, loadedAt: 1, digest: 'd'.repeat(64), apex: {}, staticEntries: [], generated: [], coresNotReady: [] };
    function fakeProcess (replyOf) {
      const ee = new EventEmitter();
      ee.send = (msg, cb) => {
        queueMicrotask(() => {
          const reply = replyOf(msg);
          if (reply !== undefined) ee.emit('message', reply);
        });
        if (cb) cb(null);
      };
      return ee;
    }
    const read = (processHandle, refresh = true) => {
      forgetLocalZone();
      return readDnsZone({ refresh, config: fakeConfig, platform: async () => store, processHandle, isWorker: true, timeoutMs: 100 });
    };
    const answered = await read(fakeProcess((m) => ({ type: 'dns:zone:reply', requestId: m.requestId, zone, refreshed: true })));
    assert.deepEqual([answered.dnsServer, answered.noAnswer, answered.refreshed, answered.digest], [true, false, true, zone.digest]);
    const none = await read(fakeProcess((m) => ({ type: 'dns:zone:reply', requestId: m.requestId, zone: null, refreshed: false })));
    assert.deepEqual([none.dnsServer, none.noAnswer, none.refreshed], [false, false, true], 'no DNS server: computed here');
    const silent = await read(fakeProcess(() => undefined));
    assert.deepEqual([silent.dnsServer, silent.noAnswer, silent.refreshed], [false, true, false], 'a DNS server that did not answer: unconfirmed');
    assert.match(silent.digest, /^[0-9a-f]{64}$/, 'the computed view, for display');
    settings['dns:active'] = false;
    const inactive = await read(fakeProcess(() => undefined));
    assert.equal(inactive.noAnswer, false, 'no dns.active: no DNS server to wait for');
    // Reads in flight share one listener.
    const busy = fakeProcess((m) => ({ type: 'dns:zone:reply', requestId: m.requestId, zone, refreshed: false }));
    await Promise.all(Array.from({ length: 15 }, () => readDnsZone({ refresh: false, config: fakeConfig, platform: async () => store, processHandle: busy, isWorker: true, timeoutMs: 100 })));
    assert.equal(busy.listenerCount('message'), 1);
  });

  it('[DNSZ17] the master: at most one reload per second, a request within it answers the last one; no DNS server, no zone', async () => {
    let reloads = 0;
    let clock = 10_000;
    const server = { zoneView: () => ({ reloads }), refreshFromPlatform: async () => { reloads++; } };
    const handler = zoneRequestHandler(server, () => {}, () => clock);
    const sent = [];
    const worker = { send: (m) => sent.push(m) };
    const ask = async (refresh) => {
      handler(worker, { type: 'dns:zone', requestId: 'r' + sent.length, refresh });
      await new Promise((resolve) => setImmediate(resolve));
      return sent[sent.length - 1];
    };
    assert.deepEqual(await ask(true), { type: 'dns:zone:reply', requestId: 'r0', zone: { reloads: 1 }, refreshed: true });
    clock += 500;
    assert.deepEqual([(await ask(true)).refreshed, reloads], [false, 1], 'within a second');
    clock += 600;
    assert.deepEqual([(await ask(true)).refreshed, reloads], [true, 2]);
    assert.deepEqual([(await ask(false)).refreshed, reloads], [false, 2], 'a read does not reload');
    handler(worker, { type: 'other' });
    assert.equal(sent.length, 4, 'other messages are not answered');
    const noDns = zoneRequestHandler(null, () => {});
    noDns(worker, { type: 'dns:zone', requestId: 'x', refresh: true });
    assert.deepEqual(sent[sent.length - 1], { type: 'dns:zone:reply', requestId: 'x', zone: null, refreshed: false });
  });

  it('[DNSZ11] /reg/records (admin key) writes, lists and removes the bare domain\'s row', async () => {
    const set = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: '@', records: { a: ['192.0.2.60'], mx: [{ priority: 0, exchange: '.' }] } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual((await platform.getDnsRecord('@')).mx, [{ priority: 0, exchange: '.' }]);
    const list = await coreRequest.get(DNS).set('authorization', adminKey);
    assert.ok(list.body.dnsRecords.some((r) => r.subdomain === '@'));
    const bad = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: '@', records: { cname: 'x.example.net' } });
    assert.equal(bad.status, 400);
    assert.deepEqual((await coreRequest.delete('/reg/records/@').set('authorization', adminKey)).body, { subdomain: '@', status: 'deleted' });
    assert.equal(await platform.getDnsRecord('@'), null);
  });

  it('[DNSZ12] the core-info row: release, dns, and domainMismatch against the platform\'s recorded domain', async () => {
    const { getAPIVersion } = require('middleware/src/project_version.ts');
    const before = await db.getPlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY);
    try {
      await db.setPlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY, JSON.stringify('recorded.' + DOMAIN));
      await withInjectedConfig({ dns: { domain: 'other.' + DOMAIN, active: true } }, async () => {
        await platform.registerSelf();
        const row = await db.getCoreInfo(coreId);
        assert.equal(row.release, String(await getAPIVersion()));
        assert.equal(row.dns, true);
        assert.equal(row.domainMismatch, true);
        const zone = await coreRequest.get(ZONE).set('authorization', adminKey);
        assert.deepEqual([zone.body.zone.recordedDomain, zone.body.zone.domainMismatch], ['recorded.' + DOMAIN, true]);
      });
      await withInjectedConfig({ dns: { domain: 'recorded.' + DOMAIN } }, async () => {
        await platform.registerSelf();
        const row = await db.getCoreInfo(coreId);
        assert.equal(row.domainMismatch, false);
      });
      // The first core records it: insert-if-absent.
      await db.deletePlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY);
      await withInjectedConfig({ dns: { domain: 'First.' + DOMAIN + '.' } }, async () => {
        await platform.registerSelf();
        assert.equal(await db.getPlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY), JSON.stringify('first.' + DOMAIN));
      });
    } finally {
      if (before == null) await db.deletePlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY);
      else await db.setPlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY, before);
      await platform.registerSelf();
    }
  });
});
