/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSOH] the OTLP headers of the telemetry backend set through the API:
 * write-only, owner with a recent second factor, bound to the stored
 * endpoint; what the workers receive at their start; the canary on a header
 * value and on a value typed as a name; the command line's bound form.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { withInjectedConfig, withMemoryConfig, childStorageEngineEnv } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const otlp = require('business/src/observability/otlpHeaders.ts');
const { buildObservabilityEnv } = require('business/src/observability/envBuilder.ts');

/* global initTests, initCore, coreRequest, assert, cuid */

const MIN = 60 * 1000;
const HEADERS = '/system/admin/observability/headers';
const OBSERVABILITY = '/system/admin/observability';
const ROWS = ['enabled', 'otlp-endpoint', 'otlp-flush-interval', 'app-name', 'log-level', 'otlp-headers'];
const CANARY = 'PSOH-canary-Lm4c-' + 'o'.repeat(16);
const NAME_CANARY = 'psoh-name-canary-' + 'n'.repeat(12);
const CLI = path.resolve(require.resolve('api-server/package.json'), '../../../bin/observability.js');

describe('[PSOH] the OTLP headers through the API', function () {
  this.timeout(120000);
  let db, adminKey, coreId, platform, keys;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.invitations.list')) await require('api-server/src/methods/systemAdminOps.ts').default(app.systemAPI);
    const config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    platform = await require('platform').getPlatform();
    coreId = platform.coreId;
    keys = { 'auth:keyRoot': adminKey };
    await reset();
  });

  async function reset () {
    for (const key of ROWS) await db.deleteObservabilityValue(key);
    for (const id of roleUsers.splice(0)) await db.deletePlatformKv('admin-role/' + id);
  }
  afterEach(reset);
  after(reset);

  async function session (role = 'owner', mfaAgo = 0) {
    const userId = 'psoh' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt: Date.now() - mfaAgo, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (headers, auth) => coreRequest.put(HEADERS).set('authorization', auth).send({ headers });
  const runCli = (args, extraEnv = {}) => {
    const res = spawnSync('node', [CLI, ...args], {
      cwd: path.resolve(path.dirname(CLI), '..'), env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv }, encoding: 'utf8', timeout: 60000
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  };

  it('[PSOH2] owner with a recent second factor; refused without a stored endpoint, without auth.keyRoot, with headers in this core\'s files, under observability: readonly; the view; the removal', async () => {
    await withMemoryConfig(keys, async () => {
      const owner = await session();
      const noEndpoint = await put({ 'x-api-key': 'v' }, owner);
      assert.equal(noEndpoint.status, 409, JSON.stringify(noEndpoint.body));
      assert.equal(noEndpoint.body.error.id, 'observability-endpoint-unset');
      await platform.setObservabilityValue('otlp-endpoint', 'https://otlp.example.com');
      const operator = await session('operator');
      const notOwner = await put({ 'x-api-key': 'v' }, operator);
      assert.equal(notOwner.status, 403, JSON.stringify(notOwner.body));
      assert.equal(notOwner.body.error.data.permission, 'config:security');
      assert.equal((await put({ 'x-api-key': 'v' }, await session('owner', 60 * MIN))).body.error?.data?.stepUp, true);
      assert.equal((await coreRequest.delete(HEADERS).set('authorization', operator)).status, 403);
      await withMemoryConfig({ 'auth:keyRoot': '' }, async () => {
        const noRoot = await put({ 'x-api-key': 'v' }, owner);
        assert.equal(noRoot.status, 409, JSON.stringify(noRoot.body));
        assert.equal(noRoot.body.error.id, 'platform-config-key-root-unset');
      });
      await withInjectedConfig({ observability: { otlp: { headers: { 'x-local': 'l' } } } }, async () => {
        assert.equal((await put({ 'x-api-key': 'v' }, owner)).body.error?.id, 'observability-headers-local');
      });
      await withInjectedConfig({ admin: { lockdown: { capabilities: { observability: 'readonly' } } } }, async () => {
        for (const res of [await put({ 'x-api-key': 'v' }, owner), await coreRequest.delete(HEADERS).set('authorization', owner)]) {
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.error.id, 'admin-lockdown-capability');
        }
      });
      for (const bad of [{}, [], { '': 'v' }, { 'bad name': 'v' }, { 'x-k': '' }, { 'x-k': 'a\nb' }, { 'x-k': 'x'.repeat(5000) },
        Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['h' + i, 'v']))]) {
        assert.equal((await put(bad, owner)).status, 400, JSON.stringify(bad).slice(0, 80));
      }
      assert.equal(await db.getObservabilityValue('otlp-headers'), null, 'nothing written');
      const set = await put({ 'x-api-key': 'k-' + CANARY, 'x-org': 'o' }, owner);
      assert.equal(set.status, 200, JSON.stringify(set.body));
      const view = set.body.observability.headers;
      assert.deepEqual({ ...view, fingerprint: undefined }, { set: true, count: 2, fingerprint: undefined, bound: true, endpointMatches: true, opensHere: true, origin: 'db' });
      assert.match(view.fingerprint, /^[0-9a-f]{8}$/);
      assert.equal(set.body.observability.headersSet, true);
      const opened = otlp.openHeaders(otlp.headersKey(adminKey), await db.getObservabilityValue('otlp-headers'));
      assert.deepEqual([opened.form, opened.endpoint], ['v2', 'https://otlp.example.com']);
      const got = await coreRequest.get(OBSERVABILITY).set('authorization', owner);
      assert.equal(got.body.observability.headers.fingerprint, view.fingerprint);
      // The former route still refuses them, and points to this one.
      const former = await coreRequest.put(OBSERVABILITY).set('authorization', owner).send({ headers: { a: 'b' } });
      assert.equal(former.status, 400);
      assert.match(former.body.error.message, /\/system\/admin\/observability\/headers/);
      const removed = await coreRequest.delete(HEADERS).set('authorization', owner);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.observability.headers.set, false);
      assert.equal(await db.getObservabilityValue('otlp-headers'), null);
    });
  });

  it('[PSOH3] the workers receive the stored headers at their start; none once the endpoint moved under them', async () => {
    await withMemoryConfig(keys, async () => {
      const owner = await session();
      await platform.setObservabilityValue('enabled', true);
      await platform.setObservabilityValue('otlp-endpoint', 'https://otlp.example.com');
      assert.equal((await put({ 'x-api-key': 'k-' + CANARY }, owner)).status, 200);
      const env = buildObservabilityEnv(await platform.getObservabilityConfig());
      assert.equal(JSON.parse(env.PRYV_OBS_HEADERS)['x-api-key'], 'k-' + CANARY);
      // The stored endpoint changed behind the API (the command line, a store writer).
      await platform.setObservabilityValue('otlp-endpoint', 'https://elsewhere.example.com');
      const moved = buildObservabilityEnv(await platform.getObservabilityConfig());
      assert.ok(moved.PRYV_OBS_HEADERS == null || Object.keys(JSON.parse(moved.PRYV_OBS_HEADERS)).length === 0, JSON.stringify(Object.keys(moved)));
      const view = (await coreRequest.get(OBSERVABILITY).set('authorization', owner)).body.observability.headers;
      assert.deepEqual([view.set, view.bound, view.endpointMatches], [true, true, false]);
    });
  });

  it('[PSOH4] the canary, as a header value and as a name: no answer, record, log or command output holds it', async () => {
    const seen = [];
    const { getLogger } = require('@pryv/boiler');
    const proto = Object.getPrototypeOf(getLogger('psoh-capture'));
    const originals = {};
    for (const level of ['debug', 'info', 'warn', 'error']) {
      originals[level] = proto[level];
      proto[level] = function (...args) { seen.push(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); return originals[level].apply(this, args); };
    }
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const error = audit.errorApiCall;
    audit.validApiCall = async function (context, result) { seen.push('record ' + JSON.stringify(context.auditIntegrityPayload ?? null)); return await valid.call(this, context, result); };
    audit.errorApiCall = async function (context, err) { seen.push('record ' + JSON.stringify(context.auditIntegrityPayload ?? null)); return await error.call(this, context, err); };
    const answers = [];
    try {
      await withMemoryConfig(keys, async () => {
        const owner = await session();
        await platform.setObservabilityValue('otlp-endpoint', 'https://otlp.example.com');
        for (const headers of [{ 'x-api-key': CANARY }, { [NAME_CANARY]: CANARY }, { [NAME_CANARY + ' bad']: CANARY }, { 'x-k': CANARY + '\n' }]) {
          answers.push(JSON.stringify((await put(headers, owner)).body));
        }
        answers.push(JSON.stringify((await coreRequest.get(OBSERVABILITY).set('authorization', owner)).body));
        answers.push(JSON.stringify((await coreRequest.get('/system/admin/config/effective').set('authorization', adminKey)).body));
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const show = runCli(['show']);
      assert.equal(show.status, 0, show.stderr);
      assert.match(show.stdout, /stored headers:\s+set, 1 header\(s\)/);
      answers.push(show.stdout + show.stderr);
      answers.push('row ' + await db.getObservabilityValue('otlp-headers'));
    } finally {
      for (const level of Object.keys(originals)) proto[level] = originals[level];
      audit.validApiCall = valid;
      audit.errorApiCall = error;
    }
    for (const needle of [CANARY, NAME_CANARY, Buffer.from(CANARY).toString('base64').slice(0, 20)]) {
      const hits = [...answers, ...seen].filter((t) => t.includes(needle));
      assert.deepEqual(hits.map((t) => t.slice(0, 200)), [], 'leaked: ' + needle);
    }
    assert.ok(seen.some((s) => s.startsWith('record ') && s.includes('"count"')), 'the acts are recorded by count and fingerprint');
  });

  /** Runs `body` while the platform row declares a change of the key root from the root in effect (the admin key's value). */
  async function duringChange (body) {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    const before = await db.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const c1 = keyRootCheck(adminKey);
    const c2 = keyRootCheck('krwr2-a-new-key-root-' + 'n'.repeat(24));
    await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId, change: { from: c1, to: c2, startedAt: Date.now(), by: coreId } }));
    try {
      await body();
    } finally {
      if (before == null) await db.deletePlatformKv(KEY_ROOT_CHECK_ROW);
      else await db.setPlatformKv(KEY_ROOT_CHECK_ROW, before);
      forgetRecordedKeyRootsForTests();
    }
  }

  it('[KRWR2] while a change of the key root is declared: the headers write refused (409) through the API and the command line unless forced; the forced writes warned and recorded', async () => {
    const audit = require('audit').default;
    const valid = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) { records.push(JSON.stringify(context.auditIntegrityPayload ?? null)); return await valid.call(this, context, result); };
    try {
      await withMemoryConfig(keys, async () => {
        const owner = await session();
        await platform.setObservabilityValue('otlp-endpoint', 'https://otlp.example.com');
        await duringChange(async () => {
          const refused = await put({ 'x-api-key': 'k-' + CANARY }, owner);
          assert.equal(refused.status, 409, JSON.stringify(refused.body));
          assert.equal(refused.body.error.id, 'platform-config-key-root-change-declared');
          assert.match(refused.body.error.message, /the OTLP headers would be sealed .* repeat with `force: true`/);
          assert.equal((await coreRequest.put(HEADERS).set('authorization', owner).send({ headers: { a: 'b' }, force: 1 })).status, 400);
          assert.equal(await db.getObservabilityValue('otlp-headers'), null, 'nothing written');
          const forced = await coreRequest.put(HEADERS).set('authorization', owner).send({ headers: { 'x-api-key': 'k-' + CANARY }, force: true });
          assert.equal(forced.status, 200, JSON.stringify(forced.body));
          assert.deepEqual(forced.body.warnings, [require('business/src/keys/keyRootGuard.ts').KEY_ROOT_CHANGE_FORCED_WARNING]);
          assert.ok(records.some((r) => r.includes('"keyRootChangeDeclared":true') && r.includes('"force":true')), 'the forced write is recorded as such');
          await db.deleteObservabilityValue('otlp-headers');
          // The command line: refused, nothing written; --force writes them, warned.
          const cliRefused = runCli(['set-header', 'x-api-key', 'cli-' + CANARY]);
          assert.equal(cliRefused.status, 1, cliRefused.stdout + cliRefused.stderr);
          assert.match(cliRefused.stderr, /set-header refused \(platform-config-key-root-change-declared\): A change of the key root is declared: the OTLP headers .* repeat with --force/);
          assert.equal(await db.getObservabilityValue('otlp-headers'), null, 'nothing written');
          const cliForced = runCli(['set-header', 'x-api-key', 'cli-' + CANARY, '--force']);
          assert.equal(cliForced.status, 0, cliForced.stdout + cliForced.stderr);
          assert.match(cliForced.stderr, /the OTLP headers written during a declared change of the key root \(forced\)/);
          assert.equal(otlp.openHeaders(otlp.headersKey(adminKey), await db.getObservabilityValue('otlp-headers')).headers['x-api-key'], 'cli-' + CANARY);
          for (const out of [cliRefused, cliForced]) assert.ok(!(out.stdout + out.stderr).includes(CANARY));
          // The forced command-line write is in the platform trail: its own act, the count of headers only.
          const storage = require('storages').auditStorage;
          if (require('@pryv/boiler').getConfigSync().get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
            const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
            const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
            const cliRecords = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.observability.headersForced'] }]] }] }))
              .map((e) => JSON.stringify(e.content));
            assert.ok(cliRecords.some((r) => r.includes('"force":true') && r.includes('"keyRootChangeDeclared":true') && r.includes('"headers":{"count":1}')), JSON.stringify(cliRecords));
            assert.ok(cliRecords.every((r) => !r.includes(CANARY) && !r.includes('x-api-key')));
          } else {
            console.log('    (no platform trail on this engine: the record of set-header --force is not asserted)');
          }
        });
      });
    } finally {
      audit.validApiCall = valid;
    }
    assert.ok(records.every((r) => !r.includes(CANARY)));
  });

  it('[KROB1] headers sealed under the previous root during a change: opened under it, applied only when bound to the stored endpoint (the binding holds under either key)', async () => {
    const { forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
    forgetRecordedKeyRootsForTests();
    const NEW_ROOT = 'krob1-a-new-key-root-' + 'r'.repeat(24);
    await platform.setObservabilityValue('otlp-endpoint', 'https://otlp.example.com');
    await withMemoryConfig({ 'auth:keyRoot': NEW_ROOT, 'auth:keyRootPrevious': adminKey }, async () => {
      // Bound to another endpoint: opens, not applied.
      await db.setObservabilityValue('otlp-headers', otlp.sealHeaders(otlp.headersKey(adminKey), { 'x-api-key': 'k-' + CANARY }, 'https://elsewhere.example.com'));
      let resolution = await platform.getObservabilityResolution();
      assert.deepEqual([resolution.storedHeaders.opens, resolution.storedHeaders.bound, resolution.storedHeaders.endpointMatches], [true, true, false]);
      assert.equal(Object.keys(resolution.values.otlp.headers ?? {}).length, 0, JSON.stringify(Object.keys(resolution.values.otlp)));
      // Bound to the stored endpoint: applied.
      await db.setObservabilityValue('otlp-headers', otlp.sealHeaders(otlp.headersKey(adminKey), { 'x-api-key': 'k-' + CANARY }, 'https://otlp.example.com'));
      resolution = await platform.getObservabilityResolution();
      assert.deepEqual([resolution.storedHeaders.opens, resolution.storedHeaders.endpointMatches], [true, true]);
      assert.equal(resolution.values.otlp.headers['x-api-key'], 'k-' + CANARY);
    });
  });

  it('[PSOH5] the command line writes the bound form; set-endpoint warns that headers bound to the former endpoint are not sent to the new one; set-header never binds again headers entered for another endpoint (dropped, counted)', async () => {
    assert.equal(runCli(['set-endpoint', 'https://otlp-a.example.com']).status, 0);
    const set = runCli(['set-header', 'x-api-key', 'cli-' + CANARY]);
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, /Bound to the stored endpoint https:\/\/otlp-a\.example\.com/);
    const opened = otlp.openHeaders(otlp.headersKey(adminKey), await db.getObservabilityValue('otlp-headers'));
    assert.deepEqual([opened.form, opened.endpoint, opened.headers['x-api-key']], ['v2', 'https://otlp-a.example.com', 'cli-' + CANARY]);
    const moved = runCli(['set-endpoint', 'https://otlp-b.example.com']);
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stderr, /entered for https:\/\/otlp-a\.example\.com: they will not be sent to the new endpoint/);
    const show = runCli(['show']);
    assert.match(show.stdout, /NOT the one in effect here: not sent/);
    const opensNow = async () => otlp.openHeaders(otlp.headersKey(adminKey), await db.getObservabilityValue('otlp-headers'));
    // The header entered for A is never bound to B: the next set-header starts from an empty map, says how many it dropped.
    const onB = runCli(['set-header', 'x-team-b', 'b']);
    assert.equal(onB.status, 0, onB.stderr);
    assert.match(onB.stderr, /1 stored header\(s\) entered for another endpoint were dropped/);
    let row = await opensNow();
    assert.deepEqual([row.form, row.endpoint, Object.keys(row.headers)], ['v2', 'https://otlp-b.example.com', ['x-team-b']]);
    // Entered for B, set on B: kept.
    const onB2 = runCli(['set-header', 'x-team-b2', 'b2']);
    assert.ok(!/dropped/.test(onB2.stderr), onB2.stderr);
    row = await opensNow();
    assert.deepEqual(Object.keys(row.headers).sort(), ['x-team-b', 'x-team-b2']);
    // Without a stored endpoint: the bound ones are not kept unbound; the new one is unbound, with a warning.
    await db.deleteObservabilityValue('otlp-endpoint');
    const unbound = runCli(['set-header', 'x-other', 'v']);
    assert.match(unbound.stderr, /not bound to one/);
    assert.match(unbound.stderr, /2 stored header\(s\) entered for an endpoint were dropped/);
    row = await opensNow();
    assert.deepEqual([row.form, row.endpoint, Object.keys(row.headers)], ['v2', null, ['x-other']]);
    // Unbound and still no endpoint stored: kept.
    runCli(['set-header', 'x-more', 'm']);
    assert.deepEqual(Object.keys((await opensNow()).headers).sort(), ['x-more', 'x-other']);
    // An endpoint stored over unbound headers: warned, and the next set-header drops them.
    const toC = runCli(['set-endpoint', 'https://otlp-c.example.com']);
    assert.match(toC.stderr, /not bound to an endpoint \(still sent to it\); the next `set-header` drops them/);
    runCli(['set-header', 'x-team-c', 'c']);
    row = await opensNow();
    assert.deepEqual([row.endpoint, Object.keys(row.headers)], ['https://otlp-c.example.com', ['x-team-c']]);
    for (const out of [set, moved, show, onB, onB2, unbound, toC]) assert.ok(!(out.stdout + out.stderr).includes(CANARY));
  });
});
