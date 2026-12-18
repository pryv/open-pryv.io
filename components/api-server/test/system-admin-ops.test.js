/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const require = createRequire(import.meta.url);

/**
 * [SYOP] the operations routes reached with an administrator session:
 * invitation tokens, observability settings, DNS records, and the platform's
 * own portal capabilities. Each with its refusals: a role without the
 * permission, a grant whose scope does not give a platform-only write, no
 * recent second factor, lockdown, break-glass, and no credential of the
 * telemetry backend answered or accepted.
 */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const INVITATIONS = '/system/admin/invitations';
const OBSERVABILITY = '/system/admin/observability';
const DNS = '/system/admin/dns/records';
const OBSERVABILITY_ROWS = ['enabled', 'otlp-endpoint', 'otlp-flush-interval', 'app-name', 'log-level', 'otlp-headers'];
const HEADER_SECRET = 'syop-header-secret-value';

describe('[SYOP] administration operations routes: invitations, observability, DNS records', function () {
  this.timeout(60000);

  let db, adminKey, coreId, platform, config;
  const fixtureSets = [];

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
    await reset();
  });

  async function reset () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
    for (const row of await db.getAllInvitationTokens()) await db.deleteInvitationToken(row.id);
    for (const key of OBSERVABILITY_ROWS) await db.deleteObservabilityValue(key);
    for (const { subdomain } of await db.getAllDnsRecords()) if (subdomain.startsWith('syop-')) await db.deleteDnsRecord(subdomain);
  }

  afterEach(reset);
  after(async () => {
    await reset();
    for (const fixtures of fixtureSets) await fixtures.clean();
  });

  /** A session of an account holding `role` at `scope`, its second factor `mfaAgo` ms old. */
  async function session (role = 'owner', scope = 'platform', mfaAgo = 0) {
    const userId = 'syop' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    await roles.grantRole(db, userId, { role, scope, grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now() - mfaAgo, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const stale = (role = 'owner', scope = 'platform') => session(role, scope, 60 * MIN);

  /** Collects the audit records (done and refused) of the methods whose id starts with `prefix`. */
  async function recording (prefix, fn) {
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const error = audit.errorApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      if (String(context.methodId).startsWith(prefix) && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, outcome: 'valid', record: context.auditIntegrityPayload, access: context.access?.id });
      return await valid.call(this, context, result);
    };
    audit.errorApiCall = async function (context, err) {
      if (String(context.methodId).startsWith(prefix) && audit.filter.isAudited(context.methodId)) records.push({ methodId: context.methodId, outcome: 'error', record: context.auditIntegrityPayload, access: context.access?.id });
      return await error.call(this, context, err);
    };
    try {
      await fn();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      audit.validApiCall = valid;
      audit.errorApiCall = error;
    }
    return records;
  }

  it('[SYOP1] the route table lists the new routes, none break-glass, each with a declared method id', () => {
    const { SYSTEM_ROUTES } = require('api-server/src/routes/system-permissions.ts');
    const lists = require('audit/src/apiMethods/adminOps.ts');
    const { ALL_METHODS_MAP, WITHOUT_USER_METHODS } = require('audit/src/ApiMethods.ts');
    const { ADMIN_ACT_METHODS } = require('audit/src/AuditFilter.ts');
    const ours = SYSTEM_ROUTES.filter((e) => /^\/system\/admin\/(invitations|observability|dns\/records)/.test(e.path));
    assert.deepEqual(ours.map((e) => e.method + ' ' + e.path + ' ' + e.rule.permission).sort(), [
      'DELETE /system/admin/dns/records/:subdomain dns:write',
      'DELETE /system/admin/invitations/:id invitations:write',
      'GET /system/admin/dns/records dns:read',
      'GET /system/admin/invitations invitations:read',
      'DELETE /system/admin/observability/headers observability:write',
      'GET /system/admin/observability observability:read',
      'POST /system/admin/dns/records dns:write',
      'POST /system/admin/invitations invitations:write',
      'PUT /system/admin/observability observability:write',
      'PUT /system/admin/observability/headers observability:write'
    ].sort());
    for (const e of ours) {
      assert.notEqual(e.rule.breakGlass, true, e.path);
      assert.equal(ALL_METHODS_MAP[e.methodId], true, e.methodId);
      if (e.method === 'GET') assert.ok(lists.notAudited.includes(e.methodId), e.methodId + ' is a read');
      else {
        assert.ok(WITHOUT_USER_METHODS.includes(e.methodId), e.methodId);
        assert.ok(ADMIN_ACT_METHODS.includes(e.methodId), e.methodId + ' is kept in the platform trail by default');
      }
    }
  });

  // ------------------------------------------------------------ invitations

  it('[SYOP2] invitations: tokens answered once with their id; the list shows ids only; delete by id', async () => {
    const auth = await session('support');
    const created = await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 3, description: 'Pilot cohort' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.headers['cache-control'], 'no-store');
    assert.equal(created.body.invitations.length, 3);
    for (const inv of created.body.invitations) {
      assert.match(inv.token, /^[0-9a-f]{32}$/);
      assert.equal(inv.id, createHash('sha256').update(inv.token).digest('hex'));
      assert.equal(inv.description, 'Pilot cohort');
      assert.match(inv.createdBy, /^syop/, 'the administrator\'s account id');
    }
    const list = await coreRequest.get(INVITATIONS).set('authorization', auth);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.invitations.map((i) => i.id).sort(), created.body.invitations.map((i) => i.id).sort());
    for (const token of created.body.invitations.map((i) => i.token)) assert.ok(!JSON.stringify(list.body).includes(token), 'no token in the list');
    assert.ok(list.body.invitations.every((i) => i.consumedAt === null && i.consumedBy === null));
    // A token created here registers an account (the platform checks it as any other).
    assert.equal(await platform.isInvitationTokenValid(created.body.invitations[0].token), true);
    // The legacy admin-key route is unchanged and sees the same rows.
    const legacy = await coreRequest.get('/reg/admin/invitations').set('authorization', adminKey);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.invitations.length, 3);

    const id = created.body.invitations[0].id;
    const del = await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auth);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual({ id: del.body.id, deleted: del.body.deleted }, { id, deleted: true });
    assert.equal(await platform.isInvitationTokenValid(created.body.invitations[0].token), false);
    assert.equal((await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auth)).status, 404, 'gone');
    assert.equal((await coreRequest.delete(INVITATIONS + '/' + created.body.invitations[1].token).set('authorization', auth)).status, 404, 'by id, never by token');
    // The admin key reaches the routes too (full scope).
    assert.equal((await coreRequest.post(INVITATIONS).set('authorization', adminKey).send({ count: 1 })).status, 201);
  });

  it('[SYOP3] invitations: refused counts and parameters', async () => {
    const auth = await session('support');
    const controls = ['line\nbreak', 'bell\u0007', 'del\u007f', 'c1\u0085', 'rtl‮override', 'isolate⁦x⁩'];
    for (const body of [{ count: 0 }, { count: 101 }, { count: 2.5 }, { count: '3' }, { count: 1, description: 3 }, { count: 1, description: 'x'.repeat(501) }, { count: 1, other: true }, ...controls.map((description) => ({ count: 1, description }))]) {
      const res = await coreRequest.post(INVITATIONS).set('authorization', auth).send(body);
      assert.equal(res.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(res.body));
    }
    assert.equal((await db.getAllInvitationTokens()).length, 0, 'nothing written on a refusal');
    assert.equal((await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 100 })).status, 201, '100 is the most');
    assert.equal((await db.getAllInvitationTokens()).length, 100);
    assert.equal((await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 1, description: 'Cohort née 2026, phase "B"' })).status, 201, 'printable text of any script passes');
  });

  it('[SYOP20] invitations: at most 10 000 rows stored, consumed ones included; past it a creation answers 409 invitations-limit', async () => {
    const { MAX_INVITATION_ROWS } = require('api-server/src/methods/systemAdminOps.ts');
    assert.equal(MAX_INVITATION_ROWS, 10000);
    const auth = await session('support');
    // The stored rows as the method reads them, without writing ten thousand rows.
    const rows = Array.from({ length: MAX_INVITATION_ROWS - 2 }, (_, i) => ({ id: String(i), consumedAt: i % 2 === 0 ? Date.now() : null }));
    const own = Object.hasOwn(platform, 'getAllInvitationTokens');
    const original = platform.getAllInvitationTokens;
    platform.getAllInvitationTokens = async () => rows;
    try {
      const refused = await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 3 });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'invitations-limit');
      assert.deepEqual(refused.body.error.data, { limit: MAX_INVITATION_ROWS, stored: MAX_INVITATION_ROWS - 2 });
      const admitted = await coreRequest.post(INVITATIONS).set('authorization', adminKey).send({ count: 2 });
      assert.equal(admitted.status, 201, 'up to the limit, also with the admin key: ' + JSON.stringify(admitted.body));
    } finally {
      if (own) platform.getAllInvitationTokens = original;
      else delete platform.getAllInvitationTokens;
    }
    assert.equal((await db.getAllInvitationTokens()).length, 2, 'only the admitted ones were written');
  });

  it('[SYOP4] invitations: the last stored token is kept while `invitationTokens` is not set (registration would open)', async () => {
    const auth = await session('support');
    const created = await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 1 });
    const id = created.body.invitations[0].id;
    const refused = await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auth);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.id, 'invitations-last-token');
    assert.equal((await db.getAllInvitationTokens()).length, 1);
    // A static list: without the stored row, its tokens would register again and again.
    await withInjectedConfig({ invitationTokens: ['syop-static'] }, async () => {
      const res = await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auth);
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'invitations-last-token');
    });
    await withInjectedConfig({ invitationTokens: [] }, async () => {
      assert.equal((await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auth)).status, 200, 'registration stays closed');
    });
  });

  it('[SYOP5] invitations: roles without the permission get 404; a read-only role lists but does not create', async () => {
    await coreRequest.post(INVITATIONS).set('authorization', adminKey).send({ count: 2 });
    const viewer = await session('viewer');
    assert.equal((await coreRequest.get(INVITATIONS).set('authorization', viewer)).status, 404);
    const auditor = await session('auditor');
    assert.equal((await coreRequest.get(INVITATIONS).set('authorization', auditor)).status, 200);
    assert.equal((await coreRequest.post(INVITATIONS).set('authorization', auditor).send({ count: 1 })).status, 404);
    const id = (await db.getAllInvitationTokens())[0].id;
    assert.equal((await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', auditor)).status, 404);
    // A support grant scoped to another core gives nothing here.
    const elsewhere = await session('support', 'core:syop-other-core');
    assert.equal((await coreRequest.get(INVITATIONS).set('authorization', elsewhere)).status, 404);
    // Invitation tokens are platform-wide rows: a support grant scoped to this core lists, never creates nor deletes.
    const here = await session('support', 'core:' + coreId);
    assert.equal((await coreRequest.get(INVITATIONS).set('authorization', here)).status, 200);
    assert.equal((await coreRequest.post(INVITATIONS).set('authorization', here).send({ count: 1 })).status, 404);
    assert.equal((await coreRequest.delete(INVITATIONS + '/' + id).set('authorization', here)).status, 404);
    assert.equal((await db.getAllInvitationTokens()).length, 2);
  });

  it('[SYOP16] invitations: who consumed a token is answered to a platform-wide reader only', async () => {
    const created = await coreRequest.post(INVITATIONS).set('authorization', adminKey).send({ count: 2 });
    const [used, free] = created.body.invitations;
    assert.equal(await platform.consumeInvitationToken(used.token, 'syop-consumer'), true);
    const listed = async (auth) => {
      const res = await coreRequest.get(INVITATIONS).set('authorization', auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.invitations;
    };
    // The account is named as the platform store holds it: its username token in hashed mode.
    const consumer = platform.hashFor('username', 'syop-consumer');
    const platformWide = await listed(await session('auditor'));
    const usedRow = platformWide.find((i) => i.id === used.id);
    assert.deepEqual({ consumed: usedRow.consumed, consumedBy: usedRow.consumedBy }, { consumed: true, consumedBy: consumer });
    if (platform.piiModeIsHashed) assert.ok(!JSON.stringify(platformWide).includes('syop-consumer'), 'no plain username in hashed mode');
    assert.equal(typeof usedRow.consumedAt, 'number');
    assert.deepEqual(platformWide.find((i) => i.id === free.id).consumed, false);
    assert.equal((await listed(adminKey)).find((i) => i.id === used.id).consumedBy, consumer, 'the admin key too');
    const scoped = await listed(await session('support', 'core:' + coreId));
    const scopedRow = scoped.find((i) => i.id === used.id);
    assert.equal(scopedRow.consumed, true);
    assert.equal(typeof scopedRow.consumedAt, 'number');
    assert.ok(!('consumedBy' in scopedRow), 'no account name to a grant scoped to a core');
    assert.ok(!JSON.stringify(scoped).includes('syop-consumer'));
  });

  it('[SYOP17] invitations: a still usable token seeded from the configuration is listed and deleted by a keyed id, never its SHA-256', async () => {
    const sha = (t) => createHash('sha256').update(t).digest('hex');
    const seeded = 'syop-chosen-word';
    await db.createInvitationToken(sha(seeded), { createdAt: Date.now(), createdBy: 'config-seed', description: 'Seeded from invitationTokens config', keyHashed: true });
    await coreRequest.post(INVITATIONS).set('authorization', adminKey).send({ count: 1 });
    const auth = await session('support');
    const list = await coreRequest.get(INVITATIONS).set('authorization', auth);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const row = list.body.invitations.find((i) => i.createdBy === 'config-seed');
    assert.match(row.id, /^[0-9a-f]{64}$/);
    assert.notEqual(row.id, sha(seeded));
    assert.ok(!JSON.stringify(list.body).includes(sha(seeded)), 'the unsalted hash is not answered');
    assert.equal((await coreRequest.delete(INVITATIONS + '/' + sha(seeded)).set('authorization', auth)).status, 404, 'not by its SHA-256');
    const del = await coreRequest.delete(INVITATIONS + '/' + row.id).set('authorization', auth);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(await db.getInvitationToken(sha(seeded)), null);
    // Once consumed, the token is useless: its own id is listed.
    await db.createInvitationToken(sha(seeded), { createdAt: Date.now(), createdBy: 'config-seed', description: '', keyHashed: true });
    assert.equal(await platform.consumeInvitationToken(seeded, 'syop-consumer'), true);
    const after = await coreRequest.get(INVITATIONS).set('authorization', auth);
    assert.ok(after.body.invitations.some((i) => i.id === sha(seeded)));
  });

  // ---------------------------------------------------------- observability

  it('[SYOP6] observability: read, change with a recent second factor, back to the defaults with null', async () => {
    const auth = await session();
    const got = await coreRequest.get(OBSERVABILITY).set('authorization', auth);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(got.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(got.body.observability).sort(),
      ['appName', 'appliesAt', 'enabled', 'endpoint', 'flushIntervalSeconds', 'headers', 'headersSet', 'logLevel', 'origins']);
    assert.equal(got.body.observability.appliesAt, 'restart');
    assert.equal(got.body.observability.headersSet, false);

    const change = { enabled: true, endpoint: 'https://otel.example.com:4318', flushIntervalSeconds: 120, appName: 'SYOP platform', logLevel: 'warn' };
    const set = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send(change);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const o = set.body.observability;
    assert.deepEqual({ enabled: o.enabled, endpoint: o.endpoint, flushIntervalSeconds: o.flushIntervalSeconds, appName: o.appName, logLevel: o.logLevel },
      { ...change, endpoint: 'https://otel.example.com:4318/' });
    assert.equal(o.origins.appName, 'db');
    // Stored as bin/observability.js stores them.
    assert.equal(await db.getObservabilityValue('otlp-flush-interval'), JSON.stringify('120'));
    assert.equal(await db.getObservabilityValue('enabled'), 'true');
    assert.deepEqual((await platform.getObservabilityConfig()).otlp.endpoint, 'https://otel.example.com:4318');

    const back = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ appName: null, logLevel: null });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(await db.getObservabilityValue('app-name'), null);
    assert.equal(back.body.observability.logLevel, 'error');
    assert.notEqual(back.body.observability.origins.appName, 'db');
    // The admin key (no second factor to give) and a private cleartext collector.
    assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', adminKey).send({ endpoint: 'http://172.17.0.1:4318' })).status, 200);
  });

  it('[SYOP7] observability: refusals (second factor, scope, values, credentials in the request)', async () => {
    const old = await stale();
    const refused = await coreRequest.put(OBSERVABILITY).set('authorization', old).send({ enabled: true });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.stepUp, true);
    assert.equal((await coreRequest.get(OBSERVABILITY).set('authorization', old)).status, 200, 'reads need no step-up');
    // `observability:write` is a platform-only write: an operator scoped to this core reads, never writes.
    const local = await session('operator', 'core:' + coreId);
    assert.equal((await coreRequest.get(OBSERVABILITY).set('authorization', local)).status, 200);
    assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', local).send({ enabled: true })).status, 404);
    const operator = await session('operator');
    assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', operator).send({ logLevel: 'info' })).status, 200);
    const support = await session('support');
    assert.equal((await coreRequest.get(OBSERVABILITY).set('authorization', support)).status, 404);

    const auth = await session();
    for (const body of [
      {},
      { enabled: 'yes' },
      { endpoint: 'http://otel.example.com:4318' },
      { endpoint: 'https://user:pass@otel.example.com' },
      { endpoint: 'https://otel.example.com/?api-key=x' },
      { endpoint: 'ftp://otel.example.com' },
      { endpoint: ' https://otel.example.com' },
      { endpoint: 'https://otel.exa\tmple.com' },
      { flushIntervalSeconds: 30 },
      { flushIntervalSeconds: 4000 },
      { logLevel: 'trace' },
      { appName: '' },
      { appName: 'a\nb' },
      { headers: { 'api-key': 'x' } },
      { otlp: { headers: { 'api-key': 'x' } } },
      { clearHeaders: 'yes' },
      { provider: 'x' }
    ]) {
      const res = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send(body);
      assert.equal(res.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(res.body));
    }
    for (const key of OBSERVABILITY_ROWS.filter((k) => k !== 'log-level')) assert.equal(await db.getObservabilityValue(key), null, key);
  });

  it('[SYOP8] observability: the OTLP headers are never answered, and a new endpoint does not inherit them', async () => {
    await platform.setObservabilityValue('otlp-endpoint', 'https://old-backend.example.com');
    await platform.setObservabilityValue('otlp-headers', JSON.stringify({ 'x-syop-key': HEADER_SECRET }));
    const auth = await session();
    const got = await coreRequest.get(OBSERVABILITY).set('authorization', auth);
    assert.equal(got.status, 200);
    assert.equal(got.body.observability.headersSet, true);
    assert.ok(!JSON.stringify(got.body).includes(HEADER_SECRET) && !JSON.stringify(got.body).includes('x-syop-key'), 'neither the value nor the name');

    const refused = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://new-backend.example.com' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.id, 'observability-headers-bound');
    assert.equal((await platform.getObservabilityConfig()).otlp.endpoint, 'https://old-backend.example.com');
    // The same endpoint again, or another setting: no conflict.
    assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://old-backend.example.com', logLevel: 'info' })).status, 200);

    const moved = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://new-backend.example.com', clearHeaders: true });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.observability.headersSet, false);
    assert.equal(await db.getObservabilityValue('otlp-headers'), null);
    assert.equal((await platform.getObservabilityConfig()).otlp.endpoint, 'https://new-backend.example.com');

    // Headers set in this core's files go with any endpoint stored here: refused.
    await withInjectedConfig({ observability: { otlp: { headers: { 'x-syop-key': HEADER_SECRET } } } }, async () => {
      const local = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://third.example.com', clearHeaders: true });
      assert.equal(local.status, 409, JSON.stringify(local.body));
      assert.equal(local.body.error.id, 'observability-headers-local');
      assert.ok(!JSON.stringify(local.body).includes(HEADER_SECRET));
    });
  });

  it('[SYOP18] observability: the stored headers bind the stored endpoint whatever this core\'s own files override', async () => {
    await platform.setObservabilityValue('otlp-endpoint', 'https://old-backend.example.com');
    await platform.setObservabilityValue('otlp-headers', JSON.stringify({ 'x-syop-key': HEADER_SECRET }));
    const auth = await session();
    // This core sets both in its files: the other cores still load the stored pair.
    const ownFiles = { observability: { otlp: { endpoint: 'https://local-backend.example.com', headers: { 'x-syop-local': 'v' } } } };
    for (const files of [ownFiles, { observability: { otlp: { headers: {} } } }]) {
      await withInjectedConfig(files, async () => {
        const res = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://new-backend.example.com' });
        assert.equal(res.status, 409, JSON.stringify(files) + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'observability-headers-bound');
      });
    }
    assert.equal(await db.getObservabilityValue('otlp-endpoint'), JSON.stringify('https://old-backend.example.com'), 'unchanged');
    // The same stored endpoint is no change; with the stored headers removed in the same act, accepted.
    await withInjectedConfig(ownFiles, async () => {
      assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://old-backend.example.com' })).status, 200);
      const moved = await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ endpoint: 'https://new-backend.example.com', clearHeaders: true });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
    });
    assert.equal(await db.getObservabilityValue('otlp-headers'), null);
    assert.equal(await db.getObservabilityValue('otlp-endpoint'), JSON.stringify('https://new-backend.example.com'));
  });

  // ------------------------------------------------------------- DNS records

  it('[SYOP9] DNS records: list, add with a recent second factor, replace, delete', async () => {
    const auth = await session();
    const set = await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-a', records: { a: ['10.1.2.3'], txt: 'hello' } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.dnsRecord, { subdomain: 'syop-a', records: { a: ['10.1.2.3'], txt: 'hello' } });
    assert.deepEqual(await platform.getDnsRecord('syop-a'), { a: ['10.1.2.3'], txt: 'hello' });
    const replaced = await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-a', records: { cname: 'elsewhere.example.com' } });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    const list = await coreRequest.get(DNS).set('authorization', await session('viewer'));
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.dnsRecords.find((r) => r.subdomain === 'syop-a'), { subdomain: 'syop-a', records: { cname: 'elsewhere.example.com' } });
    // The admin-key route reads the same store.
    assert.equal((await coreRequest.delete('/reg/records/syop-a').set('authorization', auth)).status, 404, '/reg/records stays key-only');
    const del = await coreRequest.delete(DNS + '/syop-a').set('authorization', auth);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual({ subdomain: del.body.subdomain, deleted: del.body.deleted }, { subdomain: 'syop-a', deleted: true });
    assert.equal(await platform.getDnsRecord('syop-a'), null);
    assert.equal((await coreRequest.delete(DNS + '/syop-a').set('authorization', auth)).status, 404);
    // The admin key, then /reg/records with it (shared logic, unchanged answers).
    assert.equal((await coreRequest.post(DNS).set('authorization', adminKey).send({ subdomain: 'syop-b', records: { a: '10.0.0.2' } })).status, 200);
    const legacy = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: 'syop-c', records: { a: '10.0.0.3' } });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    assert.deepEqual(legacy.body, { subdomain: 'syop-c', records: { a: '10.0.0.3' }, status: 'ok' });
    const legacyBad = await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: 'syop-c', records: { mx: 'x' } });
    assert.equal(legacyBad.status, 400);
    assert.match(legacyBad.body.error.message, /^Invalid DNS record: /);
    assert.deepEqual((await coreRequest.delete('/reg/records/syop-c').set('authorization', adminKey)).body, { subdomain: 'syop-c', status: 'deleted' });
  });

  it('[SYOP10] DNS records: refusals (second factor, scope, role, values, a name an account holds)', async () => {
    const old = await stale();
    const refused = await coreRequest.post(DNS).set('authorization', old).send({ subdomain: 'syop-s', records: { a: '10.0.0.9' } });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.data.stepUp, true);
    await platform.setDnsRecord('syop-d', { a: '10.0.0.4' });
    assert.equal((await coreRequest.delete(DNS + '/syop-d').set('authorization', old)).status, 403);
    assert.notEqual(await platform.getDnsRecord('syop-d'), null, 'kept');
    assert.equal((await coreRequest.get(DNS).set('authorization', old)).status, 200, 'reads need no step-up');
    // dns:write is platform-only: an operator scoped to this core reads, never writes.
    const local = await session('operator', 'core:' + coreId);
    assert.equal((await coreRequest.get(DNS).set('authorization', local)).status, 200);
    assert.equal((await coreRequest.post(DNS).set('authorization', local).send({ subdomain: 'syop-s', records: { a: '10.0.0.9' } })).status, 404);
    assert.equal((await coreRequest.delete(DNS + '/syop-d').set('authorization', local)).status, 404);
    assert.equal((await coreRequest.get(DNS).set('authorization', await session('support'))).status, 404);

    const auth = await session();
    for (const body of [{}, { subdomain: 'syop-s' }, { subdomain: 'SYOP-UPPER', records: { a: '10.0.0.1' } }, { subdomain: 'syop-s', records: { a: 'not-an-ip' } },
      { subdomain: 'syop-s', records: { mx: 'x' } }, { subdomain: 'syop-s', records: { a: '10.0.0.1' }, ttl: 5 }]) {
      const res = await coreRequest.post(DNS).set('authorization', auth).send(body);
      assert.equal(res.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(res.body));
    }
    assert.equal(await platform.getDnsRecord('syop-s'), null);

    const fixtures = getNewFixture();
    fixtureSets.push(fixtures);
    const username = 'syop-held-' + cuid().slice(-6).toLowerCase();
    await fixtures.user(username);
    const held = await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: username, records: { a: '10.0.0.5' } });
    assert.equal(held.status, 409, JSON.stringify(held.body));
    assert.equal(held.body.error.id, 'item-already-exists');
    assert.equal(await platform.getDnsRecord(username), null);
  });

  it('[SYOP19] DNS records: names the platform answers itself and ACME challenge records are refused here, kept for /reg/records', async () => {
    const auth = await session();
    for (const subdomain of [coreId, 'reg', 'access', '_acme-challenge', '_acme-challenge.syop-t']) {
      const res = await coreRequest.post(DNS).set('authorization', auth).send({ subdomain, records: { txt: 'syop-value' } });
      assert.equal(res.status, 409, subdomain + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'dns-name-reserved');
      assert.equal(await platform.getDnsRecord(subdomain), null, subdomain);
    }
    // An ACME name is refused before the second factor is asked for: the act can never be done here.
    const old = await stale();
    for (const req of [coreRequest.post(DNS).set('authorization', old).send({ subdomain: '_acme-challenge.syop-t', records: { txt: 'syop-value' } }),
      coreRequest.delete(DNS + '/_acme-challenge.syop-t').set('authorization', old)]) {
      const res = await req;
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'dns-name-reserved');
    }
    // The admin-key route is unchanged: an ACME record written there is not removed here either.
    try {
      assert.equal((await coreRequest.post('/reg/records').set('authorization', adminKey).send({ subdomain: '_acme-challenge.syop-t', records: { txt: 'syop-value' } })).status, 200);
      const del = await coreRequest.delete(DNS + '/_acme-challenge.syop-t').set('authorization', auth);
      assert.equal(del.status, 409, JSON.stringify(del.body));
      assert.equal(del.body.error.id, 'dns-name-reserved');
      assert.notEqual(await platform.getDnsRecord('_acme-challenge.syop-t'), null, 'kept');
    } finally {
      await db.deleteDnsRecord('_acme-challenge.syop-t');
    }
    // An existing record keeps being editable (its name is routed because it is a record).
    await platform.setDnsRecord('syop-kept', { a: '10.0.0.10' });
    await platform.refreshPlatformNames();
    assert.equal((await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-kept', records: { a: '10.0.0.11' } })).status, 200);
  });

  // --------------------------------------------------- lockdown, break-glass

  it('[SYOP11] lockdown: a read-only or hidden capability refuses its writes, reads still answer; hidden leaves the portal context', async () => {
    const auth = await session();
    await withInjectedConfig({ admin: { lockdown: { capabilities: { dns: 'readonly', invitations: 'hidden', observability: 'readonly' } } } }, async () => {
      const dns = await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-l', records: { a: '10.0.0.6' } });
      assert.equal(dns.status, 403, JSON.stringify(dns.body));
      assert.deepEqual({ id: dns.body.error.id, capability: dns.body.error.data.capability }, { id: 'admin-lockdown-capability', capability: 'dns' });
      assert.equal((await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 1 })).status, 403);
      assert.equal((await coreRequest.put(OBSERVABILITY).set('authorization', adminKey).send({ logLevel: 'info' })).status, 403, 'the admin key too');
      for (const path of [DNS, INVITATIONS, OBSERVABILITY]) assert.equal((await coreRequest.get(path).set('authorization', auth)).status, 200, path);
      const ctx = await coreRequest.get('/system/admin/portal/context').set('authorization', auth);
      assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
      assert.ok(!ctx.body.portalContext.capabilities.includes('invitations'), 'hidden');
      assert.ok(ctx.body.portalContext.capabilities.includes('observability'), 'read-only stays listed');
    });
    assert.equal(await platform.getDnsRecord('syop-l'), null);
    assert.deepEqual(await db.getAllInvitationTokens(), []);
  });

  it('[SYOP12] break-glass: the admin key reaches none of these routes; a session still does', async () => {
    const auth = await session();
    await withInjectedConfig({ auth: { adminAccessKeyScope: 'break-glass' } }, async () => {
      for (const [method, path, body] of [['get', INVITATIONS], ['post', INVITATIONS, { count: 1 }], ['get', OBSERVABILITY], ['put', OBSERVABILITY, { logLevel: 'info' }],
        ['get', DNS], ['post', DNS, { subdomain: 'syop-g', records: { a: '10.0.0.7' } }], ['delete', DNS + '/syop-g']]) {
        const req = coreRequest[method](path).set('authorization', adminKey);
        assert.equal((await (body != null ? req.send(body) : req)).status, 404, method + ' ' + path);
      }
      assert.equal((await coreRequest.get(INVITATIONS).set('authorization', auth)).status, 200);
    });
    assert.deepEqual(await db.getAllInvitationTokens(), []);
    assert.equal(await platform.getDnsRecord('syop-g'), null);
  });

  it('[SYOP13] every route answers 404 without a credential', async () => {
    for (const [method, path] of [['get', INVITATIONS], ['post', INVITATIONS], ['delete', INVITATIONS + '/' + 'a'.repeat(64)], ['get', OBSERVABILITY], ['put', OBSERVABILITY],
      ['get', DNS], ['post', DNS], ['delete', DNS + '/syop-x']]) {
      assert.equal((await coreRequest[method](path)).status, 404, method + ' ' + path);
    }
  });

  // ------------------------------------------------------------------ audit

  it('[SYOP14] the platform trail records each write, done or refused: who, what, never a token, a header or a record value', async function () {
    if (config.get('audit:active') !== true) return this.skip();
    await platform.setObservabilityValue('otlp-headers', JSON.stringify({ 'x-syop-key': HEADER_SECRET }));
    const auth = await session();
    const old = await stale();
    let tokens = [];
    const records = await recording('system.', async () => {
      const created = await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 2, description: 'secret cohort' });
      tokens = created.body.invitations.map((i) => i.token);
      await coreRequest.delete(INVITATIONS + '/' + created.body.invitations[0].id).set('authorization', auth);
      await coreRequest.get(INVITATIONS).set('authorization', auth);
      await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ appName: 'Audited name' });
      await coreRequest.put(OBSERVABILITY).set('authorization', old).send({ appName: 'Refused name' });
      await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-audit', records: { a: '10.9.9.9' } });
      await coreRequest.post(DNS).set('authorization', old).send({ subdomain: 'syop-audit2', records: { a: '10.8.8.8' } });
      await coreRequest.delete(DNS + '/syop-audit').set('authorization', auth);
    });
    const ops = records.filter((r) => /^system\.(invitations|observability|dnsRecords)\./.test(r.methodId));
    assert.deepEqual(ops.map((r) => r.methodId + ':' + r.outcome), [
      'system.invitations.create:valid',
      'system.invitations.delete:valid',
      'system.observability.set:valid',
      'system.observability.set:error',
      'system.dnsRecords.set:valid',
      'system.dnsRecords.set:error',
      'system.dnsRecords.delete:valid'
    ], 'reads are not recorded');
    for (const r of ops) {
      assert.equal(r.access, 'admin-session');
      assert.equal(r.record.subject.via, 'session');
      assert.match(r.record.subject.userId, /^syop/);
      assert.deepEqual({ role: r.record.subject.role, scope: r.record.subject.scope }, { role: 'owner', scope: 'platform' });
      const text = JSON.stringify(r.record);
      for (const secret of [...tokens, HEADER_SECRET, 'x-syop-key', 'secret cohort', '10.9.9.9', '10.8.8.8']) assert.ok(!text.includes(secret), r.methodId + ' leaks ' + secret);
    }
    assert.deepEqual(ops[0].record.diff, { count: 2 });
    assert.deepEqual(ops[2].record.diff.after, { appName: 'Audited name' });
    assert.deepEqual(ops[4].record.target, { subdomain: 'syop-audit' });
    assert.deepEqual(ops[4].record.diff, { recordTypes: ['a'] });
    assert.deepEqual(ops[5].record.target, { subdomain: 'syop-audit2' }, 'a refusal names its object');
  });

  it('[SYOP21] the platform trail records a write refused for its parameters (400) too, never the refused value', async function () {
    if (config.get('audit:active') !== true) return this.skip();
    const auth = await session();
    const answers = [];
    const records = await recording('system.', async () => {
      answers.push(await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 0 }));
      answers.push(await coreRequest.post(INVITATIONS).set('authorization', auth).send({ count: 1, description: 'syop-refused‮text' }));
      answers.push(await coreRequest.put(OBSERVABILITY).set('authorization', auth).send({ logLevel: 'syop-loud' }));
      answers.push(await coreRequest.post(DNS).set('authorization', auth).send({ subdomain: 'syop-bad', records: { a: 'syop-not-an-address' } }));
    });
    assert.deepEqual(answers.map((r) => r.status), [400, 400, 400, 400], JSON.stringify(answers.map((r) => r.body)));
    const ops = records.filter((r) => /^system\.(invitations|observability|dnsRecords)\./.test(r.methodId));
    assert.deepEqual(ops.map((r) => r.methodId + ':' + r.outcome), [
      'system.invitations.create:error',
      'system.invitations.create:error',
      'system.observability.set:error',
      'system.dnsRecords.set:error'
    ]);
    for (const r of ops) {
      assert.equal(r.access, 'admin-session');
      assert.equal(r.record.subject.via, 'session');
      const text = JSON.stringify(r.record);
      for (const value of ['syop-refused', 'syop-loud', 'syop-not-an-address']) assert.ok(!text.includes(value), r.methodId + ' records ' + value);
    }
    assert.equal((await db.getAllInvitationTokens()).length, 0);
  });

  // ----------------------------------------------------- custom capabilities

  it('[SYOP15] portal.customCapabilities: validated (x-<name>, at most 50) and offered after the built-in ones', async () => {
    const { describeCustomCapabilities, customCapabilities, CAPABILITY_NAMES } = require('business/src/admin/capabilities.ts');
    const { describeAdminConfig } = require('business/src/admin/config.ts');
    const reader = (value) => ({ get: (k) => (k === 'portal:customCapabilities' ? value : undefined) });
    assert.deepEqual(describeCustomCapabilities(reader(undefined)), { problems: [], warnings: [] });
    assert.deepEqual(describeCustomCapabilities(reader(['x-reports', 'x-a1-b2'])), { problems: [], warnings: [] });
    assert.equal(describeCustomCapabilities(reader('x-reports')).problems.length, 1, 'not a list');
    for (const bad of ['reports', 'x-', 'X-Reports', 'x-' + 'a'.repeat(41), 'x_reports', 'users', 3, null]) {
      const { problems } = describeCustomCapabilities(reader([bad]));
      assert.equal(problems.length, 1, JSON.stringify(bad));
      assert.deepEqual(problems[0].path, ['portal', 'customCapabilities', '0']);
    }
    const many = Array.from({ length: 51 }, (_, i) => 'x-c' + i);
    assert.equal(describeCustomCapabilities(reader(many)).problems.length, 1, 'more than 50');
    assert.equal(describeCustomCapabilities(reader(many.slice(0, 50))).problems.length, 0, '50 is the most');
    assert.equal(describeCustomCapabilities(reader(['x-a', 'x-a'])).warnings.length, 1, 'twice: a warning');
    assert.deepEqual(customCapabilities(reader(['x-a', 'x-a', 'bad', 'x-b'])), ['x-a', 'x-b']);

    await withInjectedConfig({ portal: { customCapabilities: ['x-reports', 'x-billing'] } }, async () => {
      assert.deepEqual(describeAdminConfig(config).problems, []);
      const ctx = await coreRequest.get('/system/admin/portal/context').set('authorization', await session());
      assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
      const caps = ctx.body.portalContext.capabilities;
      assert.deepEqual(caps.slice(-2), ['x-reports', 'x-billing']);
      assert.ok(caps.slice(0, -2).every((c) => CAPABILITY_NAMES.includes(c)));
    });
    await withInjectedConfig({ portal: { customCapabilities: ['reports'] } }, async () => {
      assert.ok(describeAdminConfig(config).problems.some((p) => /portal\.customCapabilities\[0\]/.test(p.message)), 'the boot refuses it');
    });
  });
});
