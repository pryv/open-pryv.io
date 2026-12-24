/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [SYPC] platform-wide configuration held in the platform store, over HTTP:
 * list, get, set and delete; a store row wins over the local value and the
 * list flags it; delete gives the local value back; schema refusals; the
 * step-up for a sensitive key; the effective configuration reports the
 * source `platform-db`.
 *
 * The release's keys (the service information), plus one sensitive key for
 * the step-up cases (the release has none yet).
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');

/* global initTests, initCore, coreRequest, assert */

const MIN = 60 * 1000;
const TEST_SCHEMA = Object.freeze({
  ...platformConfig.SCHEMA,
  // A key of another capability than `config` (none in the release yet).
  'test-only.dnsLabel': { schema: { type: 'string', maxLength: 20 }, appliesAt: 'live', sensitive: false, capability: 'dns' },
  'auth.passwordComplexityMinLength': { schema: { type: 'integer', minimum: 4, maximum: 64 }, appliesAt: 'live', sensitive: true, capability: 'config' },
  // An owner-only key, a key with a cross-check, a key read at boot (none in the release yet).
  'test-only.ownerKey': { schema: { type: 'string', maxLength: 20 }, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config' },
  'test-only.checked': {
    schema: { type: 'string', maxLength: 20 },
    appliesAt: 'live',
    sensitive: false,
    capability: 'config',
    crossCheck: async (c) => c.get('test-only:checked') === 'refused-by-area' ? ['test-only.checked is refused by its area'] : []
  },
  'test-only.atBoot': { schema: { type: 'string', maxLength: 20 }, appliesAt: 'restart', sensitive: false, capability: 'config' }
});
const BASE = '/system/admin/platform-config';

describe('[SYPC] platform configuration in the platform store over /system', function () {
  this.timeout(120000);
  let db, adminKey, coreId, config;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    // The portal settings route ([SYPC13]), also when this file runs alone.
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    platformConfig.setSchemaForTests(TEST_SCHEMA);
    await reset();
  });

  async function reset () {
    for (const { key } of await db.listPlatformKvEntries(platformConfig.ROW_PREFIX)) await db.deletePlatformKv(key);
    for (const { key } of await db.listPlatformKvEntries(platformConfig.HISTORY_PREFIX)) await db.deletePlatformKv(key);
    await db.deletePlatformKv(platformConfig.RESTART_REV_KEY);
    await platformConfig.loadScope(config, db, coreId);
  }

  afterEach(reset);

  after(async () => {
    await reset();
    platformConfig.setSchemaForTests(null);
    config.replaceScopeConfig('platform-store', {});
    for (const id of roleUsers) await db.deletePlatformKv('admin-role/' + id);
  });

  async function roleSession (role, mfaAt) {
    const userId = uniqueName('sypc', 20);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    return (await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN })).token;
  }
  const ownerSession = (mfaAt) => roleSession('owner', mfaAt);
  const MODE = 'oauth.clientRegistration.mode';
  const CONSENT = 'oauth.clientRegistration.levels.nonValidated.consent';
  const registration = () => require('oauth2/src/clientValidation.ts').clientRegistrationSettings(config);

  const put = (key, body, authorization = adminKey) => coreRequest.put(BASE + '/' + key).set('authorization', authorization).send(body);

  it('[SYPC1] the list shows every schema key; a key without a row reads the local value', async () => {
    const res = await coreRequest.get(BASE).set('authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(typeof res.body.rev, 'number');
    assert.ok(Array.isArray(res.body.coresBehind));
    assert.deepEqual(res.body.entries.map((e) => e.key), Object.keys(TEST_SCHEMA).sort());
    const keys = Object.keys(platformConfig.SCHEMA);
    for (const k of ['service.assets.definitions', 'service.eventTypes', 'service.home', 'service.name', 'service.support', 'service.terms',
      'oauth.clientRegistration.mode', 'oauth.clientRegistration.whoMayRegister', 'oauth.clientRegistration.levels.nonValidated.consent',
      'portal.spaces', 'portal.modules.disabled', 'portal.modules.order']) assert.ok(keys.includes(k), k);
    const name = res.body.entries.find((e) => e.key === 'service.name');
    assert.equal(name.source, 'local');
    assert.equal('value' in name, false);
    assert.deepEqual(name.effective, config.get('service:name'));
    assert.deepEqual({ appliesAt: name.appliesAt, sensitive: name.sensitive, capability: name.capability, locked: name.locked, pinnedLocal: name.pinnedLocal },
      { appliesAt: 'live', sensitive: false, capability: 'config', locked: false, pinnedLocal: false });
    const mode = res.body.entries.find((e) => e.key === 'oauth.clientRegistration.mode');
    assert.deepEqual({ capability: mode.capability, stepUp: mode.stepUp, sensitive: mode.sensitive, appliesAt: mode.appliesAt },
      { capability: 'oauthClients', stepUp: true, sensitive: false, appliesAt: 'live' });
    assert.deepEqual(res.body.configStore, { ignore: false, localOnly: [], secrets: true });
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('[SYPC2] PUT moves the key to the store (read at once), the list flags the local value it hides; DELETE gives it back', async () => {
    await withInjectedConfig({ service: { name: 'Local name' } }, async () => {
      const set = await put('service.name', { value: 'Stored name' });
      assert.equal(set.status, 200, JSON.stringify(set.body));
      assert.equal(set.body.appliesAt, 'live');
      assert.deepEqual({ source: set.body.entry.source, value: set.body.entry.value, effective: set.body.entry.effective },
        { source: 'platform-db', value: 'Stored name', effective: 'Stored name' });
      assert.equal(set.body.entry.updatedBy.kind, 'admin-key');
      assert.equal(set.body.entry.updatedBy.coreId, coreId);
      assert.equal(config.get('service:name'), 'Stored name', 'the store row wins over the test scope');
      const home = await put('service.home', { value: 'https://stored-home.example.com' });
      assert.equal(home.status, 200, JSON.stringify(home.body));
      assert.equal((await put('service.home', { value: 'ftp://not-http.example.com' })).status, 400);
      // The service information reads it at once on the writing core.
      const info = await coreRequest.get('/reg/service/info');
      assert.equal(info.status, 200, JSON.stringify(info.body));
      assert.deepEqual({ name: info.body.name, home: info.body.home }, { name: 'Stored name', home: 'https://stored-home.example.com' });
      assert.ok(info.body.api != null && info.body.register != null, 'the derived URLs are still there');
      const got = await coreRequest.get(BASE + '/service.name').set('authorization', adminKey);
      assert.equal(got.status, 200);
      assert.deepEqual(got.body.entry.localOverride, { value: 'Local name' });

      const effective = await coreRequest.get('/system/admin/config/effective').set('authorization', adminKey);
      assert.equal(effective.status, 200, JSON.stringify(effective.body).slice(0, 300));
      assert.deepEqual({ value: effective.body.keys['service.name'].value, source: effective.body.keys['service.name'].source },
        { value: 'Stored name', source: 'platform-db' });

      // A key the boot checks require: removed only when forced ([SYPC29]).
      const del = await coreRequest.delete(BASE + '/service.name?force=true').set('authorization', adminKey);
      assert.equal(del.status, 200, JSON.stringify(del.body));
      assert.equal(del.body.deleted, true);
      assert.equal(del.body.entry.source, 'local');
      assert.equal(config.get('service:name'), 'Local name', 'back to the local value');
      assert.equal((await coreRequest.get('/reg/service/info')).body.name, 'Local name');
      const again = await coreRequest.delete(BASE + '/service.name').set('authorization', adminKey);
      assert.equal(again.status, 200);
      assert.equal(again.body.deleted, false);
      assert.equal(again.body.rev, del.body.rev, 'nothing deleted: same revision');
    });
  });

  it('[SYPC3] a key outside the schema, a refused value or a malformed body is not written', async () => {
    assert.equal((await put('service.serial', { value: 'x' })).status, 404);
    assert.equal((await put('service.assets', { value: { definitions: 'https://x.example' } })).status, 404, 'an object key: its leaf only');
    assert.equal((await coreRequest.get(BASE + '/service.serial').set('authorization', adminKey)).status, 404);
    assert.equal((await coreRequest.delete(BASE + '/service.serial').set('authorization', adminKey)).status, 404);
    assert.equal((await put('not_a.key', { value: 'x' })).status, 404);
    const refused = await put('service.name', { value: '' });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.key, 'service.name');
    assert.ok(refused.body.error.data.errors.length > 0, 'the schema errors are given');
    assert.equal((await put('service.name', { value: 3 })).status, 400);
    assert.equal((await put('service.name', {})).status, 400, 'no value');
    assert.equal((await put('service.name', { value: 'x', other: 1 })).status, 400, 'unknown parameter');
    assert.deepEqual(await platformConfig.listEntries(db), []);
  });

  it('[SYPC4] a sensitive key needs a recent second factor from an administrator session; the admin key does not', async () => {
    const stale = await ownerSession(Date.now() - 60 * MIN);
    const refused = await put('auth.passwordComplexityMinLength', { value: 12 }, 'AdminSession ' + stale);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.stepUp, true);
    assert.equal((await coreRequest.delete(BASE + '/auth.passwordComplexityMinLength').set('authorization', 'AdminSession ' + stale)).status, 403);
    assert.equal(await platformConfig.getEntry(db, 'auth.passwordComplexityMinLength'), null);
    // A non-sensitive key with the same session: no step-up needed.
    assert.equal((await put('service.name', { value: 'By session' }, 'AdminSession ' + stale)).status, 200);
    const fresh = await ownerSession(Date.now());
    const ok = await put('auth.passwordComplexityMinLength', { value: 12 }, 'AdminSession ' + fresh);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.entry.updatedBy.kind, 'session');
    assert.equal(ok.body.entry.sensitive, true);
    assert.equal((await put('auth.passwordComplexityMinLength', { value: 14 })).status, 200, 'admin key');
    assert.equal(config.get('auth:passwordComplexityMinLength'), 14);
  });

  it('[SYPC5] every route answers 404 without a credential', async () => {
    assert.equal((await coreRequest.get(BASE)).status, 404);
    assert.equal((await coreRequest.put(BASE + '/service.name').send({ value: 'x' })).status, 404);
    assert.equal((await coreRequest.delete(BASE + '/service.name')).status, 404);
    assert.deepEqual(await platformConfig.listEntries(db), []);
  });

  it('[SYPC7] deleting a row of a key this release does not know needs a recent second factor', async () => {
    await db.setPlatformKv(platformConfig.ROW_PREFIX + 'newer.key', JSON.stringify({ value: 3, updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
    const stale = await ownerSession(Date.now() - 60 * MIN);
    const refused = await coreRequest.delete(BASE + '/newer.key').set('authorization', 'AdminSession ' + stale);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.stepUp, true);
    assert.notEqual(await db.getPlatformKv(platformConfig.ROW_PREFIX + 'newer.key'), null, 'kept');
    const fresh = await ownerSession(Date.now());
    const ok = await coreRequest.delete(BASE + '/newer.key').set('authorization', 'AdminSession ' + fresh);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.deleted, true);
    assert.equal(await db.getPlatformKv(platformConfig.ROW_PREFIX + 'newer.key'), null);
  });

  it('[SYPC8] the audit record of a write: key and values, never the value of a sensitive key', async function () {
    if (config.get('audit:active') !== true) return this.skip();
    const audit = require('audit').default;
    const original = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      // What the audit records: the calls its filter keeps (reads are declared not audited).
      if (String(context.methodId).startsWith('system.platformConfig.') && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, record: context.auditIntegrityPayload });
      return await original.call(this, context, result);
    };
    try {
      assert.equal((await put('service.name', { value: 'Audited name' })).status, 200);
      assert.equal((await put('auth.passwordComplexityMinLength', { value: 23 })).status, 200);
      assert.equal((await put('auth.passwordComplexityMinLength', { value: 31 })).status, 200);
      assert.equal((await coreRequest.delete(BASE + '/auth.passwordComplexityMinLength').set('authorization', adminKey)).status, 200);
      assert.equal((await coreRequest.get(BASE).set('authorization', adminKey)).status, 200);
      // A dry run (the portal's live form check), in the body or the query: not recorded.
      assert.equal((await put('service.name', { value: 'Checked only', validateOnly: true })).status, 200);
      assert.equal((await coreRequest.put(BASE + '/service.name?validateOnly=true').set('authorization', adminKey).send({ value: 'Checked only' })).status, 200);
      for (let i = 0; i < 20 && records.length < 4; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      audit.validApiCall = original;
    }
    assert.deepEqual(records.map((r) => r.methodId), ['system.platformConfig.set', 'system.platformConfig.set', 'system.platformConfig.set', 'system.platformConfig.delete'], 'reads are not recorded');
    const [name, first, second, removed] = records.map((r) => r.record);
    assert.deepEqual({ key: name.key, before: name.before, after: name.after, changed: name.changed }, { key: 'service.name', before: null, after: 'Audited name', changed: true });
    assert.equal(name.subject.via, 'admin-key');
    assert.deepEqual({ key: first.key, before: first.before, changed: first.changed }, { key: 'auth.passwordComplexityMinLength', before: null, changed: true });
    assert.equal(first.after.set, true);
    assert.equal(second.before.set, true);
    assert.equal(removed.after, null);
    for (const r of [first, second, removed]) {
      const text = JSON.stringify(r);
      assert.ok(!/\b(23|31)\b/.test(text.replace(/"fingerprint":"[0-9a-f]+"/g, '')), 'no sensitive value in ' + text);
    }
    // The test secret is too weak for a keyed fingerprint: none at all, not an unkeyed hash.
    if (first.after.fingerprint == null) assert.deepEqual(first.after, { set: true });
  });

  it('[SYPC9] a session whose role gives no configuration permission gets 404 on every route', async () => {
    // Roles other than owner arrive with role management; an unknown role grants nothing.
    const userId = uniqueName('sypcnone', 20);
    roleUsers.push(userId);
    await db.setPlatformKv('admin-role/' + userId, JSON.stringify({ grants: [{ role: 'support', scope: 'platform', grantedAt: Date.now() - 1000, grantedBy: 'test', via: 'grant' }], updatedAt: Date.now() - 1000 }));
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN });
    const auth = 'AdminSession ' + token;
    assert.equal((await coreRequest.get(BASE).set('authorization', auth)).status, 404);
    assert.equal((await coreRequest.get(BASE + '/service.name').set('authorization', auth)).status, 404);
    assert.equal((await put('service.name', { value: 'x' }, auth)).status, 404);
    assert.equal((await coreRequest.delete(BASE + '/service.name').set('authorization', auth)).status, 404);
    assert.deepEqual(await platformConfig.listEntries(db), []);
  });

  it('[SYPC10] lockdown: a read-only key, or a key whose own capability is locked, cannot be written; reads still work', async () => {
    await withInjectedConfig({ admin: { lockdown: { capabilities: { dns: 'readonly' }, platformConfig: { readonly: ['service.name'] } } } }, async () => {
      const key = await put('service.name', { value: 'Locked' });
      assert.equal(key.status, 403, JSON.stringify(key.body));
      assert.equal(key.body.error.id, 'admin-lockdown-key');
      assert.equal((await coreRequest.delete(BASE + '/service.name').set('authorization', adminKey)).status, 403);
      const cap = await put('test-only.dnsLabel', { value: 'x' });
      assert.equal(cap.status, 403, JSON.stringify(cap.body));
      assert.equal(cap.body.error.id, 'admin-lockdown-capability');
      assert.equal(cap.body.error.data.capability, 'dns');
      assert.equal((await put('service.home', { value: 'https://open.example.com' })).status, 200, 'another key stays editable');
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.equal(list.status, 200);
      const locked = Object.fromEntries(list.body.entries.map((e) => [e.key, e.locked]));
      assert.deepEqual({ name: locked['service.name'], dns: locked['test-only.dnsLabel'], home: locked['service.home'] }, { name: true, dns: true, home: false });
    });
    assert.equal(await platformConfig.getEntry(db, 'service.name'), null);
    assert.equal(await platformConfig.getEntry(db, 'test-only.dnsLabel'), null);
  });

  it('[SYPC11] the key is taken as Express decodes it, once, with its case: other forms are unknown keys', async () => {
    for (const variant of ['service%252Ename', 'Service.Name', 'SERVICE.NAME', 'service.name%20', 'service%2Fname']) {
      assert.equal((await put(variant, { value: 'x' })).status, 404, variant);
      assert.equal((await coreRequest.delete(BASE + '/' + variant).set('authorization', adminKey)).status, 404, variant);
    }
    assert.equal((await put('service%2Ename', { value: 'Encoded dot' })).status, 200, 'one encoding is the key itself');
    assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'Encoded dot');
  });

  it('[SYPC12] the keys with platform-wide reach (assets, event types): https only, and a recent second factor; the value stays shown', async () => {
    const stale = await ownerSession(Date.now() - 60 * MIN);
    for (const key of ['service.assets.definitions', 'service.eventTypes']) {
      const refused = await put(key, { value: 'https://assets.example.com/index.json' }, 'AdminSession ' + stale);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.stepUp, true, key);
      assert.equal((await put(key, { value: 'http://assets.example.com/index.json' })).status, 400, key + ': http refused');
    }
    assert.deepEqual(await platformConfig.listEntries(db), []);
    const fresh = await ownerSession(Date.now());
    const ok = await put('service.assets.definitions', { value: 'https://assets.example.com/index.json' }, 'AdminSession ' + fresh);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual({ value: ok.body.entry.value, sensitive: ok.body.entry.sensitive, stepUp: ok.body.entry.stepUp },
      { value: 'https://assets.example.com/index.json', sensitive: false, stepUp: true });
    assert.equal((await put('service.home', { value: 'https://home.example.com' }, 'AdminSession ' + stale)).status, 200, 'other keys: no step-up');
  });

  it('[SYPC13] the registration policy: `oauthClients:write` at scope platform besides `config:write`, a recent second factor; it applies at once', async () => {
    const operator = 'AdminSession ' + await roleSession('operator', Date.now());
    const refused = await put(CONSENT, { value: 'refuse' }, operator);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'oauthClients:write');
    assert.equal((await coreRequest.delete(BASE + '/' + CONSENT).set('authorization', operator)).status, 403, 'delete too');
    assert.equal((await put('portal.spaces', { value: ['admin'] }, operator)).status, 200, 'a config key: config:write is enough');
    const stale = 'AdminSession ' + await ownerSession(Date.now() - 60 * MIN);
    const noStepUp = await put(CONSENT, { value: 'refuse' }, stale);
    assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
    assert.equal(noStepUp.body.error.data.stepUp, true);
    assert.equal(await platformConfig.getEntry(db, CONSENT), null);
    assert.equal(registration().levels.nonValidated.consent, 'allow');
    const owner = 'AdminSession ' + await ownerSession(Date.now());
    const ok = await put(CONSENT, { value: 'refuse' }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.entry.value, 'refuse', 'the value is shown (not sensitive)');
    assert.equal(ok.body.appliesAt, 'live');
    assert.equal(registration().levels.nonValidated.consent, 'refuse', 'read at use: applies at once');
    assert.equal((await put(CONSENT, { value: 'deny' }, owner)).status, 400);
    assert.equal((await put('oauth.clientRegistration.levels.nonValidated', { value: { consent: 'allow' } }, owner)).status, 404, 'leaf keys only');
    assert.equal((await put('oauth.clientRegistration.limits', { value: { appsPerAccount: 3 } }, owner)).status, 404, 'the limits by their leaf keys only');
    assert.equal((await coreRequest.delete(BASE + '/' + CONSENT).set('authorization', owner)).status, 200);
    assert.equal(registration().levels.nonValidated.consent, 'allow');
    // The portal settings read at use too.
    assert.deepEqual((await coreRequest.get('/system/portal/settings')).body.spaces, ['admin']);
  });

  it('[SYPC18] `oauthClients:write` held on this core from a region grant only (operator at platform, app reviewer at the region): refused', async () => {
    const scopes = require('business/src/admin/scopes.ts');
    const hosting = scopes.hostingOf(config);
    await withInjectedConfig({ hostings: { regions: { 'sypc-eu': { zones: { 'sypc-eu-1': { hostings: { [hosting]: {} } } } } } } }, async () => {
      const userId = uniqueName('sypcreg', 19);
      roleUsers.push(userId);
      const now = Date.now() - 1000;
      await roles.grantRole(db, userId, { role: 'operator', scope: 'platform', grantedBy: 'test', via: 'grant', now });
      await roles.grantRole(db, userId, { role: 'app-reviewer', scope: 'region:sypc-eu', grantedBy: 'test', via: 'grant', now });
      // On this core the account holds both permissions: only the platform-scope check refuses.
      const row = await roles.readRoleRow(db, userId);
      const onCore = roles.permissionsOf(row, Date.now(), { core: scopes.coreContext(config) });
      assert.ok(onCore.has('config:write') && onCore.has('oauthClients:write'), 'both held on this core');
      assert.equal(roles.permissionsOf(row, Date.now()).has('oauthClients:write'), false, 'not from a platform grant');
      const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * MIN });
      const auth = 'AdminSession ' + token;
      const refused = await put(CONSENT, { value: 'refuse' }, auth);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.permission, 'oauthClients:write');
      await platformConfig.setEntry(db, CONSENT, 'refuse', { kind: 'cli', coreId: 'other-core' });
      const del = await coreRequest.delete(BASE + '/' + CONSENT).set('authorization', auth);
      assert.equal(del.status, 403, JSON.stringify(del.body));
      assert.equal(del.body.error.data.permission, 'oauthClients:write');
      assert.equal((await platformConfig.getEntry(db, CONSENT)).value, 'refuse', 'kept');
      assert.equal((await put('portal.spaces', { value: ['admin'] }, auth)).status, 200, 'a config key: config:write is enough');
    });
  });

  it('[SYPC14] a key this core pins to its files: its row is not applied here, it is not written through this core, its row can be removed', async () => {
    await withInjectedConfig({ platform: { configStore: { ignore: false, localOnly: ['oauth.clientRegistration', 'portal.spaces'] } } }, async () => {
      const owner = 'AdminSession ' + await ownerSession(Date.now());
      const refused = await put(CONSENT, { value: 'refuse' }, owner);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-pinned');
      assert.equal((await put('portal.spaces', { value: ['admin'] })).status, 403, 'the admin key too');
      // A row written through another core.
      await platformConfig.setEntry(db, CONSENT, 'refuse', { kind: 'cli', coreId: 'other-core' });
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(registration().levels.nonValidated.consent, 'allow', 'this core keeps its files\' value');
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.configStore, { ignore: false, localOnly: ['oauth.clientRegistration', 'portal.spaces'], secrets: true });
      const entry = list.body.entries.find((e) => e.key === CONSENT);
      assert.deepEqual({ pinnedLocal: entry.pinnedLocal, source: entry.source, value: entry.value }, { pinnedLocal: true, source: 'local', value: 'refuse' });
      assert.match(entry.notApplied, /localOnly/);
      assert.equal(list.body.entries.find((e) => e.key === 'portal.modules.order').pinnedLocal, false);
      assert.equal((await put('portal.modules.order', { value: ['users'] })).status, 200, 'another key stays writable');
      const del = await coreRequest.delete(BASE + '/' + CONSENT).set('authorization', owner);
      assert.equal(del.status, 200, JSON.stringify(del.body));
      assert.equal(del.body.deleted, true);
    });
  });

  it('[SYPC15] a value that cannot apply on this core (`delegated` without an OAuth extension): not loaded here, shown as not applied', async () => {
    await platformConfig.setEntry(db, MODE, 'delegated', { kind: 'cli', coreId: 'other-core' });
    await platformConfig.loadScope(config, db, coreId);
    assert.equal(config.get('oauth:clientRegistration:mode'), 'curated', 'this core stays curated');
    assert.equal(registration().mode, 'curated');
    const got = await coreRequest.get(BASE + '/' + MODE).set('authorization', adminKey);
    assert.equal(got.status, 200);
    assert.deepEqual({ source: got.body.entry.source, value: got.body.entry.value, effective: got.body.entry.effective },
      { source: 'local', value: 'delegated', effective: 'curated' });
    assert.match(got.body.entry.notApplied, /no OAuth extension/);
    // On a core with an extension the row applies.
    await withInjectedConfig({ customExtensions: { oauthExtension: '/opt/example/oauth-extension.js' } }, async () => {
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(config.get('oauth:clientRegistration:mode'), 'delegated');
      const applied = await coreRequest.get(BASE + '/' + MODE).set('authorization', adminKey);
      assert.equal(applied.body.entry.source, 'platform-db');
      assert.equal('notApplied' in applied.body.entry, false);
    });
    await platformConfig.loadScope(config, db, coreId);
    assert.equal(config.get('oauth:clientRegistration:mode'), 'curated');
  });

  it('[SYPC19] a stored scope template the installed OAuth grammar refuses: not loaded here, shown as not applied, the files\' value stays', async () => {
    const TEMPLATE = 'oauth.clientRegistration.levels.nonValidated.scopeTemplate';
    const TEMPLATE_PATH = 'oauth:clientRegistration:levels:nonValidated:scopeTemplate';
    const extension = require('oauth2').extension;
    const previous = extension.getExtension();
    const toy = {
      apiVersion: 1,
      name: 'toy-sypc',
      scopeGrammar: {
        parse (scopeString) {
          const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
          for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
          return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
        },
        echo: ({ requestedTokens }) => requestedTokens
      }
    };
    extension.setExtension(toy);
    try {
      await withInjectedConfig({ oauth: { clientRegistration: { levels: { nonValidated: { scopeTemplate: 'read/files' } } } } }, async () => {
        const refused = await put(TEMPLATE, { value: 'write/everything' });
        assert.equal(refused.status, 200, JSON.stringify(refused.body));
        assert.deepEqual({ source: refused.body.entry.source, value: refused.body.entry.value, effective: refused.body.entry.effective },
          { source: 'local', value: 'write/everything', effective: 'read/files' });
        assert.match(refused.body.entry.notApplied, /refuses this scope template/);
        assert.equal(config.get(TEMPLATE_PATH), 'read/files');
        assert.deepEqual(registration().levels.nonValidated.scopeTemplate, ['read/files'], 'the files\' template is in force');
        const listed = (await coreRequest.get(BASE).set('authorization', adminKey)).body.entries.find((e) => e.key === TEMPLATE);
        assert.match(listed.notApplied, /unknown token write\/everything/);
        const accepted = await put(TEMPLATE, { value: 'read/notes' });
        assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
        assert.equal(accepted.body.entry.source, 'platform-db');
        assert.equal('notApplied' in accepted.body.entry, false);
        assert.equal(config.get(TEMPLATE_PATH), 'read/notes');
      });
      // Without an extension the template is not read on this core: the row applies.
      extension.setExtension(null);
      await platformConfig.setEntry(db, TEMPLATE, 'write/everything', { kind: 'cli', coreId: 'other-core' });
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(config.get(TEMPLATE_PATH), 'write/everything');
      // Boot order: the store is loaded before the OAuth routes install the
      // extension; the mount loads it again, and the refused row leaves.
      extension.setExtension(toy);
      require('business/src/platformConfig/boot.ts').reloadLoadedScope(config, { warn: (m) => assert.fail(m), info: () => {} });
      for (let i = 0; i < 50 && config.get(TEMPLATE_PATH) === 'write/everything'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.notEqual(config.get(TEMPLATE_PATH), 'write/everything');
    } finally {
      extension.setExtension(previous);
    }
  });

  it('[SYPC16] `ifRev`: a write made on a revision that moved since answers 409, with the current revision', async () => {
    const rev0 = (await coreRequest.get(BASE).set('authorization', adminKey)).body.rev;
    const first = await put('service.name', { value: 'First', ifRev: rev0 });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const stale = await put('service.name', { value: 'Second', ifRev: rev0 });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.error.id, 'platform-config-rev-moved');
    assert.equal(stale.body.error.data.rev, first.body.rev);
    assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'First', 'not written');
    const staleDel = await coreRequest.delete(BASE + '/service.name?force=true&ifRev=' + rev0).set('authorization', adminKey);
    assert.equal(staleDel.status, 409);
    assert.equal(staleDel.body.error.id, 'platform-config-rev-moved');
    assert.equal((await put('service.name', { value: 'x', ifRev: 'one' })).status, 400);
    assert.equal((await put('service.name', { value: 'x', ifRev: -1 })).status, 400);
    assert.equal((await coreRequest.delete(BASE + '/service.name?ifRev=x').set('authorization', adminKey)).status, 400);
    const del = await coreRequest.delete(BASE + '/service.name?force=true&ifRev=' + first.body.rev).set('authorization', adminKey);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.deleted, true);
    assert.equal((await put('service.name', { value: 'No ifRev' })).status, 200, 'without ifRev: last writer wins, as before');
  });

  it('[SYPC17] a core that ignores the store keeps its files\' values and still writes the store for the other cores', async () => {
    await platformConfig.setEntry(db, 'service.name', 'From the store', { kind: 'cli', coreId: 'other-core' });
    await withInjectedConfig({ service: { name: 'Local name' }, platform: { configStore: { ignore: true, localOnly: [] } } }, async () => {
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(config.get('service:name'), 'Local name');
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.equal(list.body.configStore.ignore, true);
      const entry = list.body.entries.find((e) => e.key === 'service.name');
      assert.deepEqual({ source: entry.source, value: entry.value, pinnedLocal: entry.pinnedLocal }, { source: 'local', value: 'From the store', pinnedLocal: false });
      assert.match(entry.notApplied, /ignore/);
      assert.equal((await put('service.home', { value: 'https://written-through.example.com' })).status, 200);
      assert.equal((await platformConfig.getEntry(db, 'service.home')).value, 'https://written-through.example.com');
      assert.notEqual(config.get('service:home'), 'https://written-through.example.com');
      assert.equal((await coreRequest.delete(BASE + '/service.name?force=true').set('authorization', adminKey)).status, 200, 'the escape hatch: remove the row');
    });
    await platformConfig.loadScope(config, db, coreId);
  });

  it('[SYPC20] validateOnly: every check of a write, nothing written, no second factor asked; a cross-check refusal applies to writes too', async () => {
    const stale = 'AdminSession ' + await ownerSession(Date.now() - 60 * MIN);
    const putQ = (key, query, body, authorization = adminKey) => coreRequest.put(BASE + '/' + key + query).set('authorization', authorization).send(body);
    const ok = await putQ('service.eventTypes', '?validateOnly=true', { value: 'https://types.example.com/index.json' }, stale);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual({ valid: ok.body.valid, key: ok.body.key, stepUp: ok.body.stepUp, appliesAt: ok.body.appliesAt },
      { valid: true, key: 'service.eventTypes', stepUp: true, appliesAt: 'restart' });
    assert.equal(await platformConfig.getEntry(db, 'service.eventTypes'), null, 'nothing written');
    assert.equal((await putQ('service.eventTypes', '?validateOnly=true', { value: 'http://types.example.com/index.json' })).status, 400, 'the schema');
    assert.equal((await putQ('service.name', '?validateOnly=maybe', { value: 'x' })).status, 400);
    // In the body (the form clients use: an older core refuses an unknown body parameter rather than write).
    const inBody = await put('service.eventTypes', { value: 'https://types.example.com/index.json', validateOnly: true }, stale);
    assert.equal(inBody.status, 200, JSON.stringify(inBody.body));
    assert.deepEqual({ valid: inBody.body.valid, stepUp: inBody.body.stepUp }, { valid: true, stepUp: true });
    assert.equal(await platformConfig.getEntry(db, 'service.eventTypes'), null, 'nothing written');
    assert.equal((await put('service.name', { value: 'x', validateOnly: 'maybe' })).status, 400);
    assert.equal((await put('service.name', { value: 'x', validateOnly: false })).status, 200, 'false: a write');
    assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'x');
    assert.equal((await putQ('service.name', '?validateOnly=true', { value: 'y', validateOnly: false })).status, 200, 'the query wins');
    assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'x', 'the query asked a dry run');
    const area = await putQ('test-only.checked', '?validateOnly=true', { value: 'refused-by-area' });
    assert.equal(area.status, 400, JSON.stringify(area.body));
    assert.equal(area.body.error.id, 'platform-config-cross-check');
    assert.deepEqual(area.body.error.data.problems, ['test-only.checked is refused by its area']);
    const write = await put('test-only.checked', { value: 'refused-by-area' });
    assert.equal(write.status, 400);
    assert.equal(write.body.error.id, 'platform-config-cross-check');
    assert.equal((await put('test-only.checked', { value: 'accepted' })).status, 200);
    const rev = (await coreRequest.get(BASE).set('authorization', adminKey)).body.rev;
    assert.equal((await putQ('service.name', '?validateOnly=true', { value: 'x', ifRev: rev - 1 })).status, 409, 'ifRev checked');
    assert.equal((await putQ('service.name', '?validateOnly=true', { value: 'x', ifRev: rev })).status, 200);
    // The refusals of a write apply: a locked key.
    await withInjectedConfig({ admin: { lockdown: { platformConfig: { readonly: ['service.name'] } } } }, async () => {
      assert.equal((await putQ('service.name', '?validateOnly=true', { value: 'x' })).status, 403);
    });
  });

  it('[SYPC21] a key marked ownerOnly also needs `config:security` (owner, at scope platform): an operator is refused, to write and to delete', async () => {
    const operator = 'AdminSession ' + await roleSession('operator', Date.now());
    const refused = await put('test-only.ownerKey', { value: 'x' }, operator);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.permission, 'config:security');
    await platformConfig.setEntry(db, 'test-only.ownerKey', 'stored', { kind: 'cli', coreId: 'other-core' });
    const del = await coreRequest.delete(BASE + '/test-only.ownerKey').set('authorization', operator);
    assert.equal(del.status, 403, JSON.stringify(del.body));
    assert.equal((await platformConfig.getEntry(db, 'test-only.ownerKey')).value, 'stored', 'kept');
    // A row of a key this release does not know (a later release may mark it owner-only): owner only too.
    await db.setPlatformKv(platformConfig.ROW_PREFIX + 'later.ownerKey', JSON.stringify({ value: 'x', updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
    const unknownDel = await coreRequest.delete(BASE + '/later.ownerKey').set('authorization', operator);
    assert.equal(unknownDel.status, 403, JSON.stringify(unknownDel.body));
    assert.equal(unknownDel.body.error.data.permission, 'config:security');
    assert.notEqual(await db.getPlatformKv(platformConfig.ROW_PREFIX + 'later.ownerKey'), null, 'kept');
    const owner = 'AdminSession ' + await ownerSession(Date.now());
    assert.equal((await coreRequest.delete(BASE + '/later.ownerKey').set('authorization', owner)).status, 200, 'the owner removes it');
    assert.equal((await put('test-only.ownerKey', { value: 'by owner' }, owner)).status, 200);
    assert.equal((await put('test-only.ownerKey', { value: 'by key' })).status, 200, 'the admin key');
    const entry = (await coreRequest.get(BASE + '/test-only.ownerKey').set('authorization', adminKey)).body.entry;
    assert.equal(entry.ownerOnly, true);
    assert.equal((await coreRequest.get(BASE + '/service.name').set('authorization', adminKey)).body.entry.ownerOnly, false);
  });

  it('[SYPC29] removing the row of a key the boot checks require: 409 core-config-boot-required unless forced; nothing to remove, or another key: no refusal', async () => {
    const { BOOT_REQUIRED_KEYS } = platformConfig;
    assert.ok(BOOT_REQUIRED_KEYS.includes('service.name') && BOOT_REQUIRED_KEYS.includes('auth.trustedApps'));
    // (A row never holds an any-origin entry: a value of its own, not the test configuration's.)
    for (const [key, value] of [['service.name', 'Guarded name'], ['auth.trustedApps', '*@https://sypc29.example.com']]) {
      assert.equal((await put(key, { value })).status, 200, key);
      const refused = await coreRequest.delete(BASE + '/' + key).set('authorization', adminKey);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'core-config-boot-required');
      assert.equal(refused.body.error.data.key, key);
      assert.match(refused.body.error.message, /cores whose configuration files lack the line/);
      assert.equal((await platformConfig.getEntry(db, key)).value, value, key + ': still there');
      assert.equal((await coreRequest.delete(BASE + '/' + key + '?force=false').set('authorization', adminKey)).status, 409, key + ': force=false');
      assert.equal((await coreRequest.delete(BASE + '/' + key + '?force=maybe').set('authorization', adminKey)).status, 400, key + ': a malformed force');
      const forced = await coreRequest.delete(BASE + '/' + key + '?force=true').set('authorization', adminKey);
      assert.equal(forced.status, 200, JSON.stringify(forced.body));
      assert.equal(forced.body.deleted, true);
      assert.equal(await platformConfig.getEntry(db, key), null);
      // No row: nothing to refuse.
      const nothing = await coreRequest.delete(BASE + '/' + key).set('authorization', adminKey);
      assert.equal(nothing.status, 200);
      assert.equal(nothing.body.deleted, false);
    }
    // A key no boot check requires: removed without force.
    assert.ok(!BOOT_REQUIRED_KEYS.includes('auth.passwordComplexityMinLength'));
    assert.equal((await put('auth.passwordComplexityMinLength', { value: 17 })).status, 200);
    assert.equal((await coreRequest.delete(BASE + '/auth.passwordComplexityMinLength').set('authorization', adminKey)).status, 200);
  });

  it('[SYPC31] the audit record of a forced removal says `force: true`; a removal not forced has no such field', async function () {
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const since = Date.now() / 1000 - 1;
    assert.equal((await put('service.name', { value: 'Forced away' })).status, 200);
    assert.equal((await coreRequest.delete(BASE + '/service.name?force=true').set('authorization', adminKey)).status, 200);
    assert.equal((await put('test-only.dnsLabel', { value: 'plain' })).status, 200);
    assert.equal((await coreRequest.delete(BASE + '/test-only.dnsLabel').set('authorization', adminKey)).status, 200);
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    // The record of a call is written after its response: wait for both.
    const deadline = Date.now() + 10000;
    let records = [];
    const forcedOf = () => records.find((r) => r.key === 'service.name' && r.before === 'Forced away');
    const plainOf = () => records.find((r) => r.key === 'test-only.dnsLabel' && r.before === 'plain');
    while ((forcedOf() == null || plainOf() == null) && Date.now() < deadline) {
      if (records.length > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.platformConfig.delete'] }]] }] }))
        .filter((e) => e.time >= since).map((e) => e.content.record);
    }
    const forced = forcedOf();
    const plain = plainOf();
    assert.ok(forced != null && plain != null, JSON.stringify(records));
    assert.deepEqual({ before: forced.before, after: forced.after, changed: forced.changed, force: forced.force },
      { before: 'Forced away', after: null, changed: true, force: true });
    assert.deepEqual({ before: plain.before, after: plain.after, changed: plain.changed }, { before: 'plain', after: null, changed: true });
    assert.equal('force' in plain, false, JSON.stringify(plain));
  });

  it('[SYPC22] history: the changes newest first, each revertible while its row is unchanged; a revert is the value written back', async () => {
    const start = (await coreRequest.get(BASE).set('authorization', adminKey)).body.rev;
    assert.equal((await put('service.name', { value: 'H1' })).status, 200);
    assert.equal((await put('service.name', { value: 'H2' })).status, 200);
    assert.equal((await put('auth.passwordComplexityMinLength', { value: 17 })).status, 200);
    assert.equal((await coreRequest.delete(BASE + '/service.name?force=true').set('authorization', adminKey)).status, 200);
    const res = await coreRequest.get(BASE + '/history').set('authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers['cache-control'], 'no-store');
    const entries = res.body.entries.filter((h) => h.rev > start);
    assert.deepEqual(entries.map((h) => h.rev), [start + 4, start + 3, start + 2, start + 1]);
    const [removed, sensitive, second, first] = entries.map((h) => h.changes[0]);
    assert.deepEqual({ key: removed.key, before: removed.before, after: removed.after, revertible: removed.revertible },
      { key: 'service.name', before: { value: 'H2' }, after: null, revertible: true });
    assert.equal(sensitive.after.set, true);
    assert.ok(!/\b17\b/.test(JSON.stringify(sensitive).replace(/"fingerprint":"[0-9a-f]+"/g, '')), 'no sensitive value');
    assert.equal(sensitive.revertible, false);
    assert.match(sensitive.notRevertible, /sensitive/);
    assert.deepEqual({ before: second.before, after: second.after, revertible: second.revertible }, { before: { value: 'H1' }, after: { value: 'H2' }, revertible: false });
    assert.match(second.notRevertible, /changed since/);
    assert.deepEqual(first.before, null);
    assert.equal(entries[0].updatedBy.kind, 'admin-key');
    // The revert of the removal: the value written back through the normal write.
    assert.equal((await put('service.name', { value: removed.before.value })).status, 200);
    assert.equal(config.get('service:name'), 'H2');
    // A route of its own, not the key `history`.
    assert.equal((await put('history', { value: 'x' })).status, 404);
    // The removal of a row of a key this release does not know: its value is
    // kept as a sensitive one's (a later release may mark it sensitive).
    await db.setPlatformKv(platformConfig.ROW_PREFIX + 'later.secretKey', JSON.stringify({ value: 'clear-value-9137', updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
    assert.equal((await coreRequest.delete(BASE + '/later.secretKey').set('authorization', adminKey)).status, 200);
    const latest = (await coreRequest.get(BASE + '/history').set('authorization', adminKey)).body.entries[0];
    assert.equal(latest.changes[0].key, 'later.secretKey');
    assert.equal(latest.changes[0].before.set, true);
    assert.ok(!JSON.stringify(latest).includes('clear-value-9137'), 'no clear value in the history');
    assert.equal(latest.changes[0].revertible, false);
  });

  it('[SYPC32] history: an entry kept in clear for a key now sensitive, secret or unknown is served masked and not revertible', async () => {
    // A fingerprint key (the test value of auth.filesReadTokenSecret is refused as one).
    await withInjectedConfig({ auth: { filesReadTokenSecret: 'history-mask-k7Qz9Lw2Xc4Vb8Nm1Pr6Ts3Yh5Jd0Fg' } }, sypc32);
  });

  async function sypc32 () {
    // The fingerprint the write path records for a sensitive value.
    assert.equal((await put('auth.passwordComplexityMinLength', { value: 17 })).status, 200);
    const written = (await coreRequest.get(BASE + '/history').set('authorization', adminKey)).body.entries[0].changes[0];
    assert.equal(written.key, 'auth.passwordComplexityMinLength');
    // A row recorded in clear (an earlier release, or a key since marked sensitive or secret).
    const rev = (await platformConfig.currentRev(db)) + 1000;
    const clear = (value) => ({ value });
    await db.setPlatformKv(platformConfig.HISTORY_PREFIX + String(rev).padStart(12, '0'), JSON.stringify({
      rev,
      at: Date.now(),
      updatedBy: { kind: 'cli', coreId },
      changes: [
        { key: 'auth.passwordComplexityMinLength', before: null, after: clear(17) },
        { key: 'oauth.signingKeys', before: clear('clear-secret-4821'), after: null },
        { key: 'later.goneKey', before: clear('clear-gone-5307'), after: clear('clear-gone-5308') },
        { key: 'service.name', before: null, after: clear('Shown name') }
      ]
    }));
    const res = await coreRequest.get(BASE + '/history').set('authorization', adminKey);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const entry = res.body.entries.find((h) => h.rev === rev);
    const [sensitive, secret, unknown, plain] = entry.changes;
    for (const needle of ['clear-secret-4821', 'clear-gone-5307', 'clear-gone-5308']) assert.ok(!JSON.stringify(entry).includes(needle), needle);
    assert.deepEqual(sensitive.after, written.after, 'the fingerprint the write path records');
    assert.equal(typeof sensitive.after.fingerprint, 'string');
    assert.equal('value' in sensitive.after, false);
    assert.deepEqual({ revertible: sensitive.revertible, why: /sensitive/.test(sensitive.notRevertible) }, { revertible: false, why: true });
    assert.equal(secret.before.set, true);
    assert.equal(typeof secret.before.fingerprint, 'string');
    assert.deepEqual({ revertible: secret.revertible, why: /sensitive/.test(secret.notRevertible) }, { revertible: false, why: true });
    assert.deepEqual({ before: unknown.before, after: unknown.after }, { before: { set: true }, after: { set: true } }, 'only that it changed');
    assert.deepEqual({ revertible: unknown.revertible, why: /not a key/.test(unknown.notRevertible) }, { revertible: false, why: true });
    assert.deepEqual(plain.after, { value: 'Shown name' }, 'a key that is not sensitive is shown');
    // The stored row is left as it is.
    assert.ok((await db.getPlatformKv(platformConfig.HISTORY_PREFIX + String(rev).padStart(12, '0'))).includes('clear-gone-5307'));
  }

  it('[SYPC23] a change of a key read at boot lists the cores to restart (`restartPending`) until each records a restart of its workers', async () => {
    const before = await coreRequest.get(BASE).set('authorization', adminKey);
    assert.deepEqual({ restart: before.body.restartPending, host: before.body.hostRestartPending }, { restart: [], host: [] });
    const set = await put('test-only.atBoot', { value: 'v1' });
    assert.equal(set.status, 200);
    assert.equal(set.body.appliesAt, 'restart');
    const pending = await coreRequest.get(BASE).set('authorization', adminKey);
    assert.ok(pending.body.restartPending.includes(coreId), JSON.stringify(pending.body.restartPending));
    assert.deepEqual(pending.body.hostRestartPending, []);
    // The master records the revision its new workers start on.
    await platformConfig.recordBoot(db, coreId, set.body.rev, false);
    assert.ok(!(await coreRequest.get(BASE).set('authorization', adminKey)).body.restartPending.includes(coreId));
    assert.equal((await put('service.name', { value: 'live' })).status, 200);
    assert.ok(!(await coreRequest.get(BASE).set('authorization', adminKey)).body.restartPending.includes(coreId), 'a live key needs no restart');
  });

  describe('restart of the workers (`/system/admin/core/restart-workers`)', function () {
    const RESTART = '/system/admin/core/restart-workers';
    const { EventEmitter } = require('node:events');
    const workersRestart = require('api-server/src/methods/helpers/workersRestart.ts');
    const { RESTART_REQUEST, RESTART_REPLY } = require('business/src/workerRollingRestart.ts');
    let asked;
    let running;

    /** A master that answers as bin/master.js does: started, unless a run is going on. */
    function fakeMaster () {
      const handle = new EventEmitter();
      handle.send = (msg, cb) => {
        asked.push(msg);
        if (msg?.type !== RESTART_REQUEST) return cb?.(null);
        const started = msg.op === 'start' && !running;
        if (started) running = true;
        const state = running ? { state: 'running', startedAt: 1 } : { state: 'idle' };
        setImmediate(() => handle.emit('message', { type: RESTART_REPLY, requestId: msg.requestId, started, state }));
        cb?.(null);
      };
      return handle;
    }

    beforeEach(() => {
      asked = [];
      running = false;
    });
    afterEach(() => workersRestart.setMasterLinkForTests(null));

    it('[SYPC24] without a master: 503, the state reads `unavailable`', async () => {
      const res = await coreRequest.post(RESTART).set('authorization', adminKey);
      assert.equal(res.status, 503, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'core-restart-unavailable');
      const state = await coreRequest.get(RESTART).set('authorization', adminKey);
      assert.equal(state.status, 200);
      assert.deepEqual({ coreId: state.body.coreId, restart: state.body.restart }, { coreId, restart: { state: 'unavailable' } });
    });

    it('[SYPC25] asks the master: started once, 409 while it runs; `cores:write` and a recent second factor; refused by the lockdown of `cores`', async () => {
      workersRestart.setMasterLinkForTests({ processHandle: fakeMaster(), isWorker: true });
      const stale = 'AdminSession ' + await ownerSession(Date.now() - 60 * MIN);
      const noStepUp = await coreRequest.post(RESTART).set('authorization', stale);
      assert.equal(noStepUp.status, 403, JSON.stringify(noStepUp.body));
      assert.equal(noStepUp.body.error.data.stepUp, true);
      assert.equal(asked.length, 0, 'the master is not asked');
      await withInjectedConfig({ admin: { lockdown: { capabilities: { cores: 'readonly' } } } }, async () => {
        const locked = await coreRequest.post(RESTART).set('authorization', adminKey);
        assert.equal(locked.status, 403, JSON.stringify(locked.body));
        assert.equal(locked.body.error.id, 'admin-lockdown-capability');
        assert.equal((await coreRequest.get(RESTART).set('authorization', adminKey)).status, 200, 'the state is a read');
      });
      assert.equal(asked.length, 1, 'only the read asked the master');
      const operator = 'AdminSession ' + await roleSession('operator', Date.now());
      const ok = await coreRequest.post(RESTART).set('authorization', operator);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual({ coreId: ok.body.coreId, state: ok.body.restart.state }, { coreId, state: 'running' });
      assert.deepEqual(asked.map((m) => m.op), ['status', 'start']);
      const again = await coreRequest.post(RESTART).set('authorization', adminKey);
      assert.equal(again.status, 409, JSON.stringify(again.body));
      assert.equal(again.body.error.id, 'core-restart-running');
      assert.equal((await coreRequest.get(RESTART).set('authorization', operator)).body.restart.state, 'running');
      // A role without `cores:write`: the gate's 404.
      const viewer = 'AdminSession ' + await roleSession('viewer', Date.now());
      assert.equal((await coreRequest.post(RESTART).set('authorization', viewer)).status, 404);
      assert.equal((await coreRequest.get(RESTART).set('authorization', viewer)).status, 200, 'cores:read');
      assert.equal((await coreRequest.post(RESTART)).status, 404, 'no credential');
    });
  });

  it('[SYPC28] the master (its platform configuration step, in a process of its own) loads a key read at boot, follows a change, and records the revisions its workers start on', async function () {
    // The release's schema in that process: `service.eventTypes` is its key read at boot.
    const KEY = 'service.eventTypes';
    const { spawnWorkers } = require('test-helpers/src/clusterFixture.ts');
    const { childStorageEngineEnv } = require('test-helpers');
    const { fileURLToPath } = require('node:url');
    const first = 'https://types-one.example.com/index.json';
    const set = await platformConfig.setEntry(db, KEY, first, { kind: 'cli', coreId: 'other-core' });
    const master = await spawnWorkers({
      count: 1,
      workerScript: fileURLToPath(new URL('./clusterWorkers/masterPlatformConfigWorker.js', import.meta.url)),
      env: { ...childStorageEngineEnv(), platform__configPollSeconds: '1' }
    });
    try {
      const { coreId: masterCore } = await master.request(0, 'start', {});
      assert.equal(masterCore, coreId);
      assert.equal((await master.request(0, 'get', { path: 'service:eventTypes' })).value, first, 'loaded at boot');
      const row = () => db.getPlatformKv(platformConfig.CORE_REV_PREFIX + coreId).then((r) => JSON.parse(r));
      assert.deepEqual({ boot: (await row()).bootRev, host: (await row()).hostBootRev }, { boot: set.rev, host: set.rev });
      // A change through another core: the periodic check.
      const second = 'https://types-two.example.com/index.json';
      const changed = await platformConfig.setEntry(db, KEY, second, { kind: 'cli', coreId: 'other-core' });
      let seen = null;
      for (let i = 0; i < 50 && seen !== second; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        seen = (await master.request(0, 'get', { path: 'service:eventTypes' })).value;
      }
      assert.equal(seen, second, 'the master follows the store');
      assert.ok((await platformConfig.restartPending(db, [coreId])).workers.includes(coreId), 'its workers still run on the earlier revision');
      // A change through this core: the relayed message reloads at once.
      const third = 'https://types-three.example.com/index.json';
      await platformConfig.setEntry(db, KEY, third, { kind: 'cli', coreId });
      await master.request(0, 'reload', {});
      assert.equal((await master.request(0, 'get', { path: 'service:eventTypes' })).value, third);
      // A rolling restart of the workers records the revision they start on.
      await master.request(0, 'before', {});
      await master.request(0, 'after', {});
      assert.ok((await row()).bootRev > changed.rev);
      assert.deepEqual(await platformConfig.restartPending(db, [coreId]), { workers: [], host: [] });
    } finally {
      await master.stop();
    }
  });

  it('[SYPC26] the effective configuration says what each line of this core\'s own configuration does (`files`), beside the keys', async () => {
    const res = await coreRequest.get('/system/admin/config/effective').set('authorization', adminKey);
    assert.equal(res.status, 200);
    const lines = Object.entries(res.body.files);
    assert.ok(lines.length > 0, 'the test configuration file sets keys');
    for (const [k, f] of lines) {
      assert.ok(['floor', 'movable', 'removable'].includes(f.status), k);
      assert.equal(typeof f.reason, 'string', k);
      assert.ok(Array.isArray(f.layers) && f.layers.length > 0, k);
    }
    assert.equal(res.body.files['auth.adminAccessKey'].status, 'floor', 'a secret of the files stays');
    assert.ok(!JSON.stringify(res.body.files).includes(adminKey), 'no value');
    const { computeDigests } = require('business/src/effectiveConfig/snapshot.ts');
    assert.deepEqual(computeDigests(res.body.keys), res.body.configMeta.digests, 'the keys and their digests are unchanged');
    const digestOnly = await coreRequest.get('/system/admin/config/effective?digest=true').set('authorization', adminKey);
    assert.equal(digestOnly.body.files, undefined);
  });

  // The command-line tool runs in its own process, with the release's schema
  // (no key yet): what it can show here is the refusals, the stale-row
  // cleanup and the export.
  describe('bin/platform-config.js', function () {
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const run = (args) => {
      const res = spawnSync('node', [path.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    it('[SYPC6] usage, refusals, export and the removal of a row of a key this release does not know', async () => {
      assert.equal(run(['--help']).status, 0);
      assert.equal(run(['nope']).status, 2);
      assert.equal(run(['set', 'service.name']).status, 2, 'set needs a value');
      const refused = run(['set', 'not.a.release.key', '"x"']);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /not a platform configuration key/);
      assert.deepEqual(await platformConfig.listEntries(db), []);
      await db.setPlatformKv(platformConfig.ROW_PREFIX + 'old.key', JSON.stringify({ value: 'kept', updatedAt: 1, updatedBy: { kind: 'cli', coreId } }));
      const exported = run(['export']);
      assert.equal(exported.status, 0, exported.stderr);
      const doc = JSON.parse(exported.stdout);
      assert.deepEqual({ entries: doc.entries, otherKeys: doc.otherKeys }, { entries: {}, otherKeys: { 'old.key': 'kept' } });
      const listed = run(['list']);
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stdout, /old\.key = "kept" {2}\[not a key of this release: ignored here, a newer core may use it\]/);
      // An export imports back (its rows of other keys are left out); a row of another release is refused.
      const fs = require('node:fs');
      const os = require('node:os');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sypc-'));
      try {
        fs.writeFileSync(path.join(dir, 'export.json'), JSON.stringify(doc));
        const back = run(['import', path.join(dir, 'export.json')]);
        assert.equal(back.status, 0, back.stderr);
        assert.match(back.stdout, /Not imported \(keys this release does not know\): old\.key/);
        assert.match(back.stdout, /0 key\(s\) imported/);
        fs.writeFileSync(path.join(dir, 'stale.json'), JSON.stringify({ entries: { 'old.key': 'x' } }));
        const stale = run(['import', path.join(dir, 'stale.json')]);
        assert.equal(stale.status, 1);
        assert.match(stale.stderr, /nothing imported:\n {2}old\.key: not a key of this release/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const unset = run(['unset', 'old.key']);
      assert.equal(unset.status, 0, unset.stderr);
      assert.equal(await db.getPlatformKv(platformConfig.ROW_PREFIX + 'old.key'), null);
    });

    it('[SYPC27] history, revert and the files report', async () => {
      const set = run(['set', 'service.name', 'From the shell']);
      assert.equal(set.status, 0, set.stderr);
      const rev = await platformConfig.currentRev(db);
      const history = run(['history']);
      assert.equal(history.status, 0, history.stderr);
      assert.match(history.stdout, new RegExp('revision ' + rev + ' at .* by cli on '));
      assert.match(history.stdout, /service\.name: \(no row\) -> "From the shell"/);
      assert.equal(run(['revert', '999999']).status, 1);
      assert.equal(run(['revert']).status, 2);
      // Changed since: refused, nothing reverted.
      await platformConfig.setEntry(db, 'service.name', 'Changed', { kind: 'cli', coreId });
      const refused = run(['revert', String(rev)]);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /nothing reverted:\n {2}service\.name: changed since/);
      const back = run(['revert', String(rev + 1)]);
      assert.equal(back.status, 0, back.stderr);
      assert.match(back.stdout, /reverted service\.name to "From the shell"/);
      assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'From the shell');
      // `--force` (write although the boot checks of the key's area refuse it) goes with set, import, revert only.
      assert.equal(run(['list', '--force']).status, 2);
      const forced = run(['set', 'service.name', 'Forced', '--force']);
      assert.equal(forced.status, 0, forced.stderr);
      // Writing the value the row holds already changes nothing (no revision).
      const revBefore = await platformConfig.currentRev(db);
      assert.equal(run(['set', 'service.name', 'Forced']).status, 0);
      assert.equal(await platformConfig.currentRev(db), revBefore);
      const report = run(['files-report']);
      assert.equal(report.status, 0, report.stderr);
      assert.match(report.stdout, /key\(s\) set in this core's files, environment or command line: \d+ removable, \d+ movable to the platform store, \d+ staying\./);
      assert.ok(!report.stdout.includes(adminKey), 'no value printed');
    });

    it('[SYPC30] unset, and a revert that removes the row, of a key the boot checks require: refused without --force', async () => {
      assert.equal(run(['set', 'service.name', 'From the shell']).status, 0);
      const created = await platformConfig.currentRev(db);
      const refused = run(['unset', 'service.name']);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /refused: service\.name is required at boot; the cores whose files lack the line lose the value at once/);
      assert.match(refused.stderr, /--force removes it anyway/);
      assert.equal((await platformConfig.getEntry(db, 'service.name')).value, 'From the shell', 'still there');
      const revertRefused = run(['revert', String(created)]);
      assert.equal(revertRefused.status, 1);
      assert.match(revertRefused.stderr, /service\.name: required at boot/);
      const forced = run(['unset', 'service.name', '--force']);
      assert.equal(forced.status, 0, forced.stderr);
      assert.match(forced.stdout, /Removed although the boot checks require service\.name \(--force\)/);
      assert.equal(await platformConfig.getEntry(db, 'service.name'), null);
      const nothing = run(['unset', 'service.name']);
      assert.equal(nothing.status, 0, nothing.stderr);
      assert.match(nothing.stdout, /nothing to do/);
      assert.equal(run(['core', 'list', '--force']).status, 2, '--force goes with unset, not with list');
    });
  });
});
