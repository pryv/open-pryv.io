/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * regression suite — exercises the multi-core / dnsLess=false
 * behaviours surfaced during the pryv.me migration session on 2026-04-20.
 *
 * Covers:
 *   [MC-FWD] cross-core registration transparent forward
 *   [MC-ACC] /reg/access POST + GET response shape (authUrl, poll, lang, serviceInfo)
 *   [MC-SVC] /service/info required fields + version
 *
 * Sequential because it mutates shared config + global.fetch.
 */

const assert = require('node:assert');
const { listeningAgent, snapshotMemoryConfig, injectTestConfigSnapshot } = require('test-helpers');
const cuid = require('cuid');
const charlatan = require('charlatan');

const { getConfig } = require('@pryv/boiler');
const { getApplication } = require('api-server/src/application.ts');
const { platform } = require('platform');
const accessState = require('../src/routes/reg/accessState.ts');

const DOMAIN = 'test-plan37.pryv.li';
const CORE_A = 'core-a';
const CORE_B = 'core-b';

function buildCoreUrl (coreId) {
  // Slash-terminated to match Platform.coreIdToUrl() convention.
  return 'https://' + coreId + '.' + DOMAIN + '/';
}

describe('[RGMD] register: multi-core (dnsLess=false path)', function () {
  this.timeout(60000);

  let config;
  let savedIntegrityCheck;
  let savedPlatformData;
  let preExistingUserIds;
  let savedMemoryService;
  let restoreCore;
  let restoreTestScope;

  function getPlatformDB () {
    return require('storages').platformDB;
  }

  before(async function () {
    savedIntegrityCheck = process.env.DISABLE_INTEGRITY_CHECK;
    process.env.DISABLE_INTEGRITY_CHECK = '1';
    config = await getConfig();
    const app = getApplication(true);
    await app.initiate();
    await platform.init();
    // Snapshot config keys we mutate so later tests (e.g. [SINF], [SVIF]) see
    // the original `service.*` / `core.*` / `core:isSingleCore` values —
    // without this the multi-core URL rewrites and single-core resets leak
    // across describes. (`dns.domain` only lives in the test scope.)
    const memoryService = config.store.stores.memory.get('service');
    savedMemoryService = memoryService === undefined ? undefined : structuredClone(memoryService);
    restoreCore = snapshotMemoryConfig(['core:url', 'core:id', 'core:isSingleCore']);
    // The test scope as the run set it (initCore's dnsLess baseline included):
    // put back as it was, never emptied, so later files keep their topology.
    restoreTestScope = injectTestConfigSnapshot({});
    const allData = await getPlatformDB().exportAll();
    savedPlatformData = allData.filter(e => e.username != null);
    // Users present before this suite keep their platform entries (restored
    // in `after`), so they must also keep their account data.
    const { getUsersRepository } = require('business/src/users/index.ts');
    preExistingUserIds = new Set((await (await getUsersRepository()).getAllUsersIdAndName()).map(u => u.id));
    await getPlatformDB().clearAll();
    if (savedPlatformData.length > 0) {
      await getPlatformDB().importAll(savedPlatformData);
    }
  });

  after(async function () {
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    // Only the users this suite created: see reg-multicore.test.js.
    for (const u of await usersRepository.getAllUsersIdAndName()) {
      if (!preExistingUserIds.has(u.id)) await usersRepository.deleteOne(u.id, u.username);
    }
    await getPlatformDB().clearAll();
    if (savedPlatformData && savedPlatformData.length > 0) {
      await getPlatformDB().importAll(savedPlatformData);
    }
    if (restoreTestScope != null) restoreTestScope();
    // Restore mutated keys to their pre-describe values. Only the keys config
    // plugins claim with set() at boot (service, core:*) are restored in the
    // memory scope; dns:domain came from the test scope, put back as it was above.
    // The memory scope's own values as they were: a copy of a merged value
    // there (the whole `service` object, a default core:id) would hide the
    // platform store and every later injection of the test scope.
    const memory = config.store.stores.memory;
    if (savedMemoryService === undefined) memory.clear('service');
    else memory.set('service', savedMemoryService);
    if (restoreCore != null) restoreCore();
    await platform.registerSelf();
    await accessState.clear();
    if (savedIntegrityCheck != null) {
      process.env.DISABLE_INTEGRITY_CHECK = savedIntegrityCheck;
    } else {
      delete process.env.DISABLE_INTEGRITY_CHECK;
    }
  });

  async function setupMultiCore (selfId) {
    config.injectTestConfig({
      dnsLess: { isActive: false },
      dns: { domain: DOMAIN },
      core: {
        id: selfId,
        ip: '10.0.0.1',
        hosting: 'us-east-1',
        available: true
      }
    });
    config.set('core:isSingleCore', false);
    config.set('core:url', buildCoreUrl(selfId));
    config.set('core:id', selfId);
    await platform.registerSelf();
    await getPlatformDB().setCoreInfo('single', {
      id: 'single', available: false
    });
  }

  async function seedCore (coreId, info) {
    await getPlatformDB().setCoreInfo(coreId, Object.assign({
      id: coreId,
      ip: null,
      ipv6: null,
      cname: null,
      hosting: null,
      available: true
    }, info));
  }

  // ----------------------------------------------------------------
  // [MC-FWD] cross-core registration transparent forward
  // ----------------------------------------------------------------
  describe('[MC-FWD] cross-core registration forward', function () {
    let request;
    let realFetch;
    let forwardCalls;
    let forwardHandler; // ({url, options}) -> {ok,status,json} | throws
    let fwdSnapshot;

    const TARGET_FORWARD_URL = buildCoreUrl(CORE_B) + 'users';

    function installFetchInterceptor () {
      realFetch = global.fetch;
      global.fetch = async function (url, options) {
        if (url === TARGET_FORWARD_URL) {
          forwardCalls.push({ url, options });
          if (!forwardHandler) {
            throw new Error('no forwardHandler set');
          }
          return forwardHandler({ url, options });
        }
        return realFetch(url, options);
      };
    }

    function restoreFetch () {
      if (realFetch) global.fetch = realFetch;
      realFetch = null;
    }

    before(async function () {
      fwdSnapshot = (await getPlatformDB().exportAll()).filter(e => e.username != null);
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B, { hosting: 'eu-central-1' });

      const app = getApplication(true);
      await app.initiate();
      await require('../src/methods/auth/register.ts').default(app.api);
      request = await listeningAgent(app.expressApp);
    });

    beforeEach(function () {
      forwardCalls = [];
      forwardHandler = null;
      installFetchInterceptor();
    });

    afterEach(async function () {
      restoreFetch();
      await getPlatformDB().clearAll();
      if (fwdSnapshot.length > 0) {
        await getPlatformDB().importAll(fwdSnapshot);
      }
      await platform.registerSelf();
      await seedCore(CORE_B, { hosting: 'eu-central-1' });
    });

    it('[MC11] forwards POST to target core when hosting maps elsewhere', async function () {
      const username = 'fwd01' + cuid.slug().toLowerCase();
      const fakeTargetResponse = {
        meta: { apiVersion: '2.0.0-pre.2', serverTime: 1.0 },
        username,
        apiEndpoint: 'https://tok@' + username + '.' + DOMAIN + '/'
      };
      forwardHandler = async () => ({
        ok: true,
        status: 201,
        json: async () => fakeTargetResponse
      });

      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'eu-central-1',
        insurancenumber: charlatan.Number.number(3)
      });

      assert.strictEqual(res.status, 201, 'forward should yield 201: ' + JSON.stringify(res.body));
      // Forward was called exactly once, to the target core's /users endpoint
      assert.strictEqual(forwardCalls.length, 1, 'forward must happen exactly once');
      const { url: forwardedUrl, options: forwardedOptions } = forwardCalls[0];
      assert.strictEqual(forwardedUrl, buildCoreUrl(CORE_B) + 'users',
        'forward target must be target core /users');
      assert.strictEqual(forwardedOptions.method, 'POST');
      const forwardedBody = JSON.parse(forwardedOptions.body);
      assert.strictEqual(forwardedBody.username, username);
      assert.strictEqual(forwardedBody.hosting, 'eu-central-1');
      // Target's response passes through to the client (minus target's meta)
      assert.strictEqual(res.body.username, username);
      assert.strictEqual(res.body.apiEndpoint, fakeTargetResponse.apiEndpoint);
      // The legacy redirect shape (`core.url`) must NOT appear — client is
      // transparently receiving target's response, not a "re-POST" directive.
      assert.ok(!res.body.core, 'response must not contain legacy `core.url` redirect');
    });

    it('[MC21] the forward is signed for its body and names the landing core', async function () {
      const { REGISTRATION_FORWARD_HEADER, verifyRegistrationForward } = require('business/src/auth/registrationForward.ts');
      const username = 'fwd15' + cuid.slug().toLowerCase();
      forwardHandler = async () => ({ ok: true, status: 201, json: async () => ({ username, apiEndpoint: 'https://x/' }) });
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'eu-central-1',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const { options } = forwardCalls[0];
      assert.strictEqual(options.redirect, 'error', 'redirects are not followed');
      const key = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      const forward = verifyRegistrationForward(options.headers[REGISTRATION_FORWARD_HEADER], key, options.body);
      assert.ok(forward != null, 'valid signature');
      assert.strictEqual(forward.from, CORE_A);
      assert.strictEqual(verifyRegistrationForward(options.headers[REGISTRATION_FORWARD_HEADER], key, options.body.replace(username, username + 'x')), null, 'bound to the body');
    });

    it('[MC22] a signed forward is created here, never forwarded again', async function () {
      const { REGISTRATION_FORWARD_HEADER, signRegistrationForward } = require('business/src/auth/registrationForward.ts');
      const key = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      const username = 'fwd16' + cuid.slug().toLowerCase();
      // hosting maps to another core: without the forward header this core would forward it
      const body = { appId: 'test-app', username, email: charlatan.Internet.email(), password: 'testpassword', hosting: 'eu-central-1', insurancenumber: String(charlatan.Number.number(3)) };
      const res = await request.post('/users')
        .set(REGISTRATION_FORWARD_HEADER, signRegistrationForward(key, CORE_B, '203.0.113.9', JSON.stringify(body)))
        .send(body);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(forwardCalls.length, 0, 'not forwarded again');
      assert.ok(!res.body.core, 'no redirect');
    });

    it('[MC23] a forged or replayed forward header is refused', async function () {
      const { REGISTRATION_FORWARD_HEADER, signRegistrationForward } = require('business/src/auth/registrationForward.ts');
      const key = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
      const body = { appId: 'test-app', username: 'fwd17' + cuid.slug().toLowerCase(), email: charlatan.Internet.email(), password: 'testpassword', hosting: 'eu-central-1', insurancenumber: '123' };
      for (const header of [
        signRegistrationForward('not-the-key-' + cuid(), CORE_B, '203.0.113.9', JSON.stringify(body)),
        signRegistrationForward(key, CORE_B, '203.0.113.9', JSON.stringify(body), Date.now() - 5 * 60_000),
        'v1;from=x'
      ]) {
        const res = await request.post('/users').set(REGISTRATION_FORWARD_HEADER, header).send(body);
        assert.strictEqual(res.status, 403, header + ' ' + JSON.stringify(res.body));
      }
      assert.strictEqual(forwardCalls.length, 0);
    });

    it('[MC11B] POST /reg/users alias accepts local registration', async function () {
      // `regSubdomainPathMap` in multi-core mode prepends `/reg` to every
      // path when Host is reg./access./mfa., so `POST reg.{domain}/users`
      // arrives at the app as `POST /reg/users`. Must route to the same
      // `auth.register` handler as `POST /users`.
      const username = 'regu' + cuid.slug().toLowerCase();
      const res = await request.post('/reg/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'us-east-1',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(forwardCalls.length, 0,
        'forward must not happen for local hosting: ' + JSON.stringify(res.body));
      assert.strictEqual(res.status, 201,
        '/reg/users should succeed: ' + JSON.stringify(res.body));
      assert.ok(res.body.apiEndpoint, 'should return apiEndpoint');
    });

    it('[MC12] does NOT forward when hosting maps to self', async function () {
      const username = 'fwd02' + cuid.slug().toLowerCase();
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'us-east-1',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(forwardCalls.length, 0,
        'forward must not happen when target is self: ' + JSON.stringify(res.body));
      assert.strictEqual(res.status, 201,
        'local registration should succeed: ' + JSON.stringify(res.body));
      assert.ok(res.body.apiEndpoint, 'should return apiEndpoint for local registration');
    });

    it('[MC13] does NOT leak user-core row when forward fails', async function () {
      const username = 'fwd03' + cuid.slug().toLowerCase();
      forwardHandler = async () => {
        throw new Error('target unreachable');
      };

      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'eu-central-1',
        insurancenumber: charlatan.Number.number(3)
      });

      // Forward failed → response is an error
      assert.notStrictEqual(res.status, 201, 'forward failure must not report 201');
      // user-core row MUST NOT be written — the previous design wrote it
      // during validateRegistration before forwarding, which left
      // orphaned mappings when the client didn't follow the redirect.
      const coreId = await platform.getUserCore(username);
      assert.strictEqual(coreId, null,
        'user-core/' + username + ' must not exist after failed forward');
    });
  });

  // ----------------------------------------------------------------
  // [MC-ACC] /reg/access POST + GET response shape
  // ----------------------------------------------------------------
  describe('[MC-ACC] /reg/access response shape', function () {
    let request;

    before(async function () {
      await setupMultiCore(CORE_A);
      const app = getApplication(true);
      await app.initiate();
      request = await listeningAgent(app.expressApp);
    });

    it('[MC14] POST /reg/access returns {status, key, authUrl, poll, poll_rate_ms}', async function () {
      const res = await request.post('/reg/access').send({
        requestingAppId: 'test-app',
        requestedPermissions: [{ streamId: '*', level: 'read' }]
      });
      assert.strictEqual(res.status, 201);
      const body = res.body;
      assert.strictEqual(body.status, 'NEED_SIGNIN');
      assert.ok(body.key, 'must return key');
      assert.ok(body.poll, 'must return poll URL');
      assert.ok(body.poll.startsWith(buildCoreUrl(CORE_A)),
        'poll URL must be core-affine (pointing at this core): ' + body.poll);
      assert.strictEqual(typeof body.poll_rate_ms, 'number', 'must return poll_rate_ms');
      // authUrl is populated only when access.defaultAuthUrl is configured.
      if (body.authUrl) {
        assert.ok(body.authUrl.includes('key=' + body.key),
          'authUrl must include the key query param');
        assert.ok(body.authUrl.includes('poll='),
          'authUrl must include the poll query param');
      }
      // Calling-app surface is trimmed — service metadata + echoed input
      // fields live on the GET poll path (used by the auth UI). The SDK
      // resolves service metadata from `/service/info` if it needs it.
      assert.strictEqual(body.serviceInfo, undefined);
      assert.strictEqual(body.url, undefined);
      assert.strictEqual(body.lang, undefined);
      assert.strictEqual(body.requestingAppId, undefined);
      assert.strictEqual(body.requestedPermissions, undefined);
    });

    it('[MC15] GET /reg/access/:key NEED_SIGNIN response includes poll, authUrl, serviceInfo', async function () {
      const postRes = await request.post('/reg/access').send({
        requestingAppId: 'test-app',
        requestedPermissions: [{ streamId: '*', level: 'read' }]
      });
      const key = postRes.body.key;

      const getRes = await request.get('/reg/access/' + key);
      assert.strictEqual(getRes.status, 201);
      const body = getRes.body;
      assert.strictEqual(body.status, 'NEED_SIGNIN');
      assert.strictEqual(body.key, key);
      assert.ok(body.poll, 'GET response must include poll URL');
      assert.strictEqual(body.poll, postRes.body.poll,
        'GET poll URL must equal the one returned on POST');
      assert.ok(body.serviceInfo, 'GET must include serviceInfo');
      assert.ok(body.serviceInfo.name, 'serviceInfo.name must be set');
      assert.strictEqual(typeof body.poll_rate_ms, 'number');
      assert.strictEqual(body.lang, 'en');
    });
  });

  // ----------------------------------------------------------------
  // [MC-RST] v1→v2 restore: user-core rows from register/servers.jsonl.gz
  // ----------------------------------------------------------------
  describe('[MC-RST] RestoreOrchestrator user-core from register mappings', function () {
    let rstSnapshot;

    before(async function () {
      rstSnapshot = (await getPlatformDB().exportAll()).filter(e => e.username != null);
      // Clear any core-info rows leaked from previous describes (e.g. core-b
      // from [MC-FWD]). This test requires exactly one *available* core
      // so `defaultCoreId = availableCores[0].id` resolves deterministically.
      await getPlatformDB().clearAll();
      if (rstSnapshot.length > 0) {
        await getPlatformDB().importAll(rstSnapshot);
      }
      await setupMultiCore(CORE_A);
      // Only one available core in the destination cluster (CORE_A / self)
      // — that's the fallback when multi-core resolution can't pick
      // a specific target. Seed a non-available other core to confirm
      // it's not selected.
    });

    afterEach(async function () {
      await getPlatformDB().clearAll();
      if (rstSnapshot.length > 0) {
        await getPlatformDB().importAll(rstSnapshot);
      }
      await platform.registerSelf();
    });

    it('[MC16] assigns user-core to the single available core when restoring v1 register mappings', async function () {
      const { createBackupReader } = require('../../../storages/interfaces/backup/BackupReader.ts');
      const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
      // Build an in-memory reader with ONLY readServerMappings populated
      // (platform data empty; no users to restore here — we're testing
      // the register-mappings loop in isolation).
      const fakeMappings = [
        { username: 'rstuser1', server: 'co1.old-host.example' },
        { username: 'rstuser2', server: 'co1.old-host.example' }
      ];
      const reader = createBackupReader({
        async readManifest () { return { users: [], compressed: false }; },
        async * readPlatformData () { /* nothing */ },
        async readServerMappings () {
          async function * iter () { for (const m of fakeMappings) yield m; }
          return iter();
        },
        async openUser () { throw new Error('not used in this test'); },
        async close () { /* no-op */ }
      });

      const orchestrator = new RestoreOrchestrator();
      await orchestrator.init();
      await orchestrator._restorePlatform(reader);

      // Both users should be mapped to CORE_A (the sole available core)
      for (const u of ['rstuser1', 'rstuser2']) {
        const coreId = await platform.getUserCore(u);
        assert.strictEqual(coreId, CORE_A,
          `user-core/${u} should be mapped to ${CORE_A} (sole available core)`);
      }
    });
  });

  // ----------------------------------------------------------------
  // [MC-SVC] /service/info required fields + version
  // ----------------------------------------------------------------
  describe('[MC-SVC] /service/info', function () {
    let request;

    before(async function () {
      await setupMultiCore(CORE_A);
      config.injectTestConfig({
        dnsLess: { isActive: false },
        dns: { domain: DOMAIN },
        core: { id: CORE_A, ip: '10.0.0.1', hosting: 'us-east-1', available: true },
        service: {
          name: 'Test Service',
          serial: '2026042001',
          home: 'https://sw.' + DOMAIN,
          support: 'https://example.com/support',
          terms: 'https://example.com/terms',
          eventTypes: 'https://example.com/event-types.json'
        }
      });
      config.set('core:isSingleCore', false);
      config.set('core:url', buildCoreUrl(CORE_A));
      config.set('core:id', CORE_A);
      // public-url.js config plugin is NOT loaded in the test boiler init
      // (tests use a minimal plugin set). Invoke it manually so `service.register`
      // / `service.access` reflect the current multi-core config instead of
      // whatever stale value boiler loaded from the service-info file.
      // Mirrors bin/master.js's plugin chain for a multi-core core.
      await require('../../../config/plugins/public-url').load(config);

      const app = getApplication(true);
      await app.initiate();
      // initiate() registers routes but not API methods (methods live in
      // server.js::registerApiMethods which runs in the worker boot path,
      // not in tests). Register service.info here so /reg/service/info
      // doesn't 404 with "invalid-method".
      require('../src/methods/service.ts').default(app.api);
      request = await listeningAgent(app.expressApp);
    });

    it('[MC17] /reg/service/info has all required fields', async function () {
      const res = await request.get('/reg/service/info');
      assert.strictEqual(res.status, 200);
      const b = res.body;
      for (const f of ['name', 'serial', 'home', 'support', 'terms', 'eventTypes', 'api', 'access', 'register']) {
        assert.ok(b[f], 'service/info must include `' + f + '` — got: ' + JSON.stringify(b));
      }
    });

    it('[MC18] /reg/service/info exposes `version` so SDKs pick the direct-core /users endpoint', async function () {
      const res = await request.get('/reg/service/info');
      assert.ok(res.body.version, 'version field must be present for lib-js ≥1.6.0 path selection');
    });

    it('[MC19] register/access URLs use reserved subdomains (reg.{domain}, access.{domain}) in multi-core mode', async function () {
      const res = await request.get('/reg/service/info');
      assert.ok(res.body.register.includes('reg.' + DOMAIN),
        'register URL should point at reg.{domain}: ' + res.body.register);
      assert.ok(res.body.access.includes('access.' + DOMAIN),
        'access URL should point at access.{domain}: ' + res.body.access);
    });
  });

  describe('[MCIP] registerSelf CoreInfo.ip — dns.publicIp fallback', function () {
    // The embedded DNS answers reg/access/mfa + `<coreId>.<domain>` from
    // CoreInfo.ip. Deployments configured via the wizard or a bootstrap
    // bundle set dns.publicIp but not core.ip — without the fallback their
    // self-registration carries no ip and those names return empty answers.
    afterEach(async function () {
      restoreTestScope();
    });

    it('[MCIP1] falls back to dns.publicIp when dns.active is on and core.ip is unset', async function () {
      config.injectTestConfig({
        dns: { active: true, domain: DOMAIN, publicIp: '203.0.113.7' },
        core: { id: CORE_A }
      });
      await platform.registerSelf();
      const info = await getPlatformDB().getCoreInfo(CORE_A);
      assert.strictEqual(info.ip, '203.0.113.7');
    });

    it('[MCIP2] explicit core.ip wins over dns.publicIp', async function () {
      config.injectTestConfig({
        dns: { active: true, domain: DOMAIN, publicIp: '203.0.113.7' },
        core: { id: CORE_A, ip: '10.0.0.1' }
      });
      await platform.registerSelf();
      const info = await getPlatformDB().getCoreInfo(CORE_A);
      assert.strictEqual(info.ip, '10.0.0.1');
    });

    it('[MCIP3] no fallback when dns.active is off', async function () {
      config.injectTestConfig({
        dns: { active: false, publicIp: '203.0.113.7' },
        core: { id: CORE_A }
      });
      await platform.registerSelf();
      const info = await getPlatformDB().getCoreInfo(CORE_A);
      assert.ok(info.ip == null, 'ip should stay unset, got: ' + info.ip);
    });
  });
});
