/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Multi-core acceptance tests.
 *
 * These tests inject multi-core config (dns:domain, core:id, hostings)
 * and seed PlatformDB with fake cores — no second instance needed.
 * Sequential because config injection affects shared state.
 *
 * IMPORTANT: We never call clearAll() on PlatformDB — that would destroy
 * user-unique/indexed entries for static test users (userzero etc.).
 * Instead, we only add core-info and user-core entries, which are
 * harmless for other tests (single-core mode ignores them).
 */

const assert = require('node:assert');
const { listeningAgent, snapshotMemoryConfig, injectTestConfigSnapshot } = require('test-helpers');
const cuid = require('cuid');
const charlatan = require('charlatan');

const { getConfig } = require('@pryv/boiler');
const { getApplication } = require('api-server/src/application.ts');
const { platform } = require('platform');
const accessState = require('../src/routes/reg/accessState.ts');

const DOMAIN = 'test-multicore.pryv.li';
const CORE_A = 'core-a';
const CORE_B = 'core-b';

function buildCoreUrl (coreId) {
  // Slash-terminated to match Platform.coreIdToUrl() convention
  // (matches serviceInfo.{register,api,access}).
  return 'https://' + coreId + '.' + DOMAIN + '/';
}

describe('[RGMC] register: multi-core', function () {
  this.timeout(60000);

  let config;
  let savedIntegrityCheck;
  // The core id before this suite: put back with the single-core config, so
  // later suites of the same process do not run as `core-a`. Both restore the
  // memory scope's own values (config.set() writes there, above every injected
  // scope): copying the merged id (the default `single`) into that scope would
  // hide every later injection of `core.id` for the rest of the run.
  let restoreCoreId;
  let restoreCore;
  let restoreTestScope;

  function getPlatformDB () {
    return require('storages').platformDB;
  }

  let savedPlatformData;
  let preExistingUserIds;

  before(async function () {
    savedIntegrityCheck = process.env.DISABLE_INTEGRITY_CHECK;
    process.env.DISABLE_INTEGRITY_CHECK = '1';
    config = await getConfig();
    restoreCoreId = snapshotMemoryConfig(['core:id']);
    restoreCore = snapshotMemoryConfig(['core:isSingleCore', 'core:url', 'core:id']);
    // The test scope as the run set it (initCore's dnsLess baseline included):
    // put back as it was, never emptied, so later files keep their topology.
    restoreTestScope = injectTestConfigSnapshot({});
    // Ensure storages are initialized
    const app = getApplication(true);
    await app.initiate();
    await platform.init();
    // Save user-unique/indexed entries. exportAll() also picks up user-core/
    // entries which parseEntry misinterprets — filter those out (username=undefined)
    const allData = await getPlatformDB().exportAll();
    savedPlatformData = allData.filter(e => e.username != null);
    // Users present before this suite keep their platform entries (restored
    // in `after`), so they must also keep their account data.
    const { getUsersRepository } = require('business/src/users/index.ts');
    preExistingUserIds = new Set((await (await getUsersRepository()).getAllUsersIdAndName()).map(u => u.id));
    // Clear stale core-info and user-core entries from previous test runs
    await getPlatformDB().clearAll();
    if (savedPlatformData.length > 0) {
      await getPlatformDB().importAll(savedPlatformData);
    }
  });

  after(async function () {
    // Clean up users created during multi-core tests, and only those: deleting
    // a pre-existing user here while restoring its platform entries below
    // left the platform DB and the users repository out of step.
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    for (const u of await usersRepository.getAllUsersIdAndName()) {
      if (!preExistingUserIds.has(u.id)) await usersRepository.deleteOne(u.id, u.username);
    }
    // Restore PlatformDB to pre-test state (user entries only, no core entries)
    await getPlatformDB().clearAll();
    if (savedPlatformData && savedPlatformData.length > 0) {
      await getPlatformDB().importAll(savedPlatformData);
    }
    // Re-register default 'single' core for subsequent tests
    if (restoreTestScope != null) restoreTestScope();
    if (restoreCore != null) restoreCore();
    await platform.registerSelf();
    await accessState.clear();
    // Restore integrity check
    if (savedIntegrityCheck != null) {
      process.env.DISABLE_INTEGRITY_CHECK = savedIntegrityCheck;
    } else {
      delete process.env.DISABLE_INTEGRITY_CHECK;
    }
  });

  /**
   * Inject multi-core config and re-register self.
   */
  async function setupMultiCore (selfId, extra) {
    const inject = Object.assign({
      dnsLess: { isActive: false },
      dns: { domain: DOMAIN },
      core: {
        id: selfId,
        ip: '10.0.0.1',
        hosting: 'us-east-1',
        available: true
      }
    }, extra);
    config.injectTestConfig(inject);
    // core-identity plugin used config.set() at boot (highest nconf priority);
    // must also use config.set() to override. Other keys (dns:domain) go
    // through the test scope only: a set() value would outrank every later
    // injection for the rest of the run.
    config.set('core:isSingleCore', false);
    config.set('core:url', buildCoreUrl(selfId));
    config.set('core:id', selfId);
    await platform.registerSelf();
    // Disable the default 'single' core entry (registered at Platform.init())
    // so it doesn't interfere with multi-core selection
    await getPlatformDB().setCoreInfo('single', {
      id: 'single', available: false
    });
  }

  /**
   * Seed a fake remote core in PlatformDB.
   */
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

  function restoreSingleCore () {
    restoreTestScope();
    config.set('core:isSingleCore', true);
    config.set('core:url', null);
    if (restoreCoreId != null) restoreCoreId();
  }

  // ----------------------------------------------------------------
  // 1. Cross-core registration: transparent server-side forward
  //    changed the behaviour from "return redirect to
  //    client" to "HTTPS-forward the POST to target, return target's
  //    response". These tests stub global.fetch to simulate the target
  //    core without booting a second instance. See reg-2core-seq.test.js
  //    for the real-two-core e2e counterpart.
  // ----------------------------------------------------------------
  describe('[MC01] registration cross-core forward', function () {
    let request;
    let mc01Snapshot;
    let realFetch;
    let forwardCalls;
    let forwardHandler;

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
      mc01Snapshot = (await getPlatformDB().exportAll()).filter(e => e.username != null);

      await setupMultiCore(CORE_A);
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      // Give core-a some users so core-b is preferred by selectCoreForRegistration
      await platform.setUserCore('existing1', CORE_A);
      await platform.setUserCore('existing2', CORE_A);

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
      if (mc01Snapshot.length > 0) {
        await getPlatformDB().importAll(mc01Snapshot);
      }
      await platform.registerSelf();
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      await platform.setUserCore('existing1', CORE_A);
      await platform.setUserCore('existing2', CORE_A);
    });

    after(restoreSingleCore);

    it('[MC01A] HTTPS-forwards POST to target core and returns target response', async function () {
      const username = 'mc01a' + cuid.slug().toLowerCase();
      const fakeTargetApiEndpoint = 'https://tok@' + username + '.' + DOMAIN + '/';
      forwardHandler = async () => ({
        ok: true,
        status: 201,
        json: async () => ({
          meta: { apiVersion: '2.0.0-pre.2', serverTime: 1.0 },
          username,
          apiEndpoint: fakeTargetApiEndpoint
        })
      });
      // hosting=us-east-1 matches BOTH core-a and core-b; selectCoreForRegistration
      // tiebreaks on load, picking core-b (0 users vs core-a's 2 existing*). So
      // this exercises the genuine cross-core forward path deterministically.
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'us-east-1',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(res.status, 201,
        'registration should succeed: ' + JSON.stringify(res.body));
      // Forward happened exactly once, to target core's /users
      assert.strictEqual(forwardCalls.length, 1);
      assert.strictEqual(forwardCalls[0].url, buildCoreUrl(CORE_B) + 'users');
      // Target's response shape is what client sees (no legacy `core.url` redirect)
      assert.strictEqual(res.body.username, username);
      assert.strictEqual(res.body.apiEndpoint, fakeTargetApiEndpoint);
      assert.ok(!res.body.core, 'forward path must not include legacy redirect shape');
    });

    it('[MCHR1] a hosting no core serves refuses the registration: no forward, no account, nothing reserved', async function () {
      const username = 'mchr1' + cuid.slug().toLowerCase();
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'mchr1-nowhere',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
      assert.deepStrictEqual(res.body.error.data, { param: 'hosting', reason: 'hosting-unknown' });
      assert.strictEqual(forwardCalls.length, 0);
      assert.strictEqual(await platform.getUserCore(username), null);
      const { getUsersRepository } = require('business/src/users/index.ts');
      assert.ok(await (await getUsersRepository()).getUserIdForUsername(username) == null, 'no account');
    });

    it('[MCHR2] the hosting key auth.hostings lists (no hostings configured: `default`) is accepted and placed by load', async function () {
      const listed = await request.get('/reg/hostings');
      assert.strictEqual(listed.status, 200);
      const key = Object.keys(listed.body.regions.default.zones.default.hostings)[0];
      assert.strictEqual(key, 'default');
      const username = 'mchr2' + cuid.slug().toLowerCase();
      forwardHandler = async () => ({ ok: true, status: 201, json: async () => ({ username, apiEndpoint: 'https://tok@' + username + '.' + DOMAIN + '/' }) });
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: key,
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(forwardCalls.length, 1, 'placed on the least loaded core');
    });

    it('[MC01B] does NOT leak user-core row when forward fails — atomic', async function () {
      const username = 'mc01b' + cuid.slug().toLowerCase();
      forwardHandler = async () => { throw new Error('target unreachable'); };
      const res = await request.post('/users').send({
        appId: 'test-app',
        username,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'us-east-1',
        insurancenumber: charlatan.Number.number(3)
      });
      // Forward failed → error response
      assert.notStrictEqual(res.status, 201);
      // PlatformDB must not have a stranded user-core mapping. Previous
      // design (legacy redirect) wrote it during validateRegistration
      // BEFORE asking the client to retry, so non-compliant SDKs left
      // orphaned rows. The forward approach owns the PlatformDB write
      // on the target core, atomically with the user-data insert.
      const coreId = await platform.getUserCore(username);
      assert.strictEqual(coreId, null,
        'user-core/' + username + ' must not exist when forward fails');
    });

    // The registration email gate must be decided on the LANDING core, before
    // the forward: the landing core never proxies a request the target would
    // reject, and it never consumes a proof the target still needs.
    describe('[EMCX] registration email gate across cores', function () {
      const challenge = require('business/src/emails/challenge.ts');
      const { injectTestConfigSnapshot } = require('test-helpers');
      // Snapshot/restore rather than config.set: a set() outranks the injected
      // test scope and would leave the gate forced off for later suites.
      let restoreGate;

      before(function () {
        restoreGate = injectTestConfigSnapshot({
          account: {
            emailVerification: {
              requireAtRegistration: true,
              registrationCodeResendCooldownMs: 0
            }
          }
        });
      });

      after(function () {
        restoreGate();
      });

      it('[EMCX1] refuses an unproved registration before forwarding it', async function () {
        const username = 'emcx1' + cuid.slug().toLowerCase();
        forwardHandler = async () => { throw new Error('must not forward'); };
        const res = await request.post('/users').send({
          appId: 'test-app',
          username,
          email: charlatan.Internet.email(),
          password: 'testpassword',
          hosting: 'us-east-1',
          insurancenumber: charlatan.Number.number(3)
        });
        assert.strictEqual(res.status, 403, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'forbidden');
        assert.strictEqual(forwardCalls.length, 0,
          'an unproved registration must never reach the target core');
      });

      it('[EMCX2] forwards the proof and leaves it unconsumed on the landing core', async function () {
        const username = 'emcx2' + cuid.slug().toLowerCase();
        const email = 'emcx2-' + cuid.slug().toLowerCase() + '@test.com';
        const created = await challenge.createChallenge(email);
        assert.strictEqual(created.ok, true);
        const verified = await challenge.verifyChallenge(email, created.code);
        assert.strictEqual(verified.ok, true, JSON.stringify(verified));
        const proof = verified.proof;

        const fakeTargetApiEndpoint = 'https://tok@' + username + '.' + DOMAIN + '/';
        forwardHandler = async () => ({
          ok: true,
          status: 201,
          json: async () => ({
            meta: { apiVersion: '2.0.0-pre.2', serverTime: 1.0 },
            username,
            apiEndpoint: fakeTargetApiEndpoint
          })
        });

        const res = await request.post('/users').send({
          appId: 'test-app',
          username,
          email,
          emailProof: proof,
          password: 'testpassword',
          hosting: 'us-east-1',
          insurancenumber: charlatan.Number.number(3)
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.body));
        assert.strictEqual(forwardCalls.length, 1);
        assert.strictEqual(JSON.parse(forwardCalls[0].options.body).emailProof, proof,
          'the proof must travel with the forwarded body');
        assert.strictEqual(await challenge.checkProof(email, proof), true,
          'the landing core must leave the proof for the target core to consume');
      });
    });
  });

  // ----------------------------------------------------------------
  // 1b. Cross-core username availability (issue 122): the username checks +
  //     registration/rename gates must see names hosted on OTHER cores via the
  //     shared user-core map, not just this core's local index. "A user on
  //     another core" is, to this in-process test, a user-core row pointing
  //     elsewhere with no local index entry.
  // ----------------------------------------------------------------
  describe('[MCUC] cross-core username availability', function () {
    let request;
    let snapshot;
    // Local users created here that outlive their own test — cleaned in after()
    // so later suites keep their static fixtures (never call deleteAll here).
    let createdUsers;
    // Hosted on CORE_B (routing row only, no local user) — the reported case.
    const GHOST = 'mcucghost' + cuid.slug().toLowerCase();

    before(async function () {
      createdUsers = [];
      // Start from a clean map (strip stray user-core rows left by [MC01]) so
      // load-based core selection is deterministic.
      snapshot = (await getPlatformDB().exportAll()).filter(e => e.username != null);
      await getPlatformDB().clearAll();
      if (snapshot.length > 0) await getPlatformDB().importAll(snapshot);
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      const app = getApplication(true);
      await app.initiate();
      await require('../src/methods/auth/register.ts').default(app.api);
      request = await listeningAgent(app.expressApp);
      await platform.setUserCore(GHOST, CORE_B);
    });

    after(async function () {
      const { getUsersRepository } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      // Remove ONLY the users this block created (deleteAll would strip the
      // static fixtures every later suite depends on).
      for (const u of createdUsers) {
        try { await usersRepository.deleteOne(u.id, u.username); } catch (e) { /* best effort */ }
      }
      await getPlatformDB().clearAll();
      if (snapshot.length > 0) await getPlatformDB().importAll(snapshot);
      restoreSingleCore();
      await platform.registerSelf();
    });

    it('[MCUC1] check_username reports a name hosted on another core as reserved', async function () {
      const res = await request.get('/reg/' + GHOST + '/check_username');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.reserved, true,
        'a username hosted on another core must read reserved:true');
    });

    it('[MCUC2] check_username reports a genuinely-free name as available', async function () {
      const free = 'mcucfree' + cuid.slug().toLowerCase();
      const res = await request.get('/reg/' + free + '/check_username');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.reserved, false);
    });

    it('[MCUC3] registering a cross-core-held name is rejected, routing row intact', async function () {
      // GHOST sits on CORE_B (1 user) vs self CORE_A (0), so load-based
      // selection keeps this registration on self — no forward — and the
      // platform-wide existence check rejects it before core assignment.
      const res = await request.post('/users').send({
        appId: 'test-app',
        username: GHOST,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        hosting: 'us-east-1',
        insurancenumber: charlatan.Number.number(3)
      });
      assert.strictEqual(res.status, 409,
        'must reject with item-already-exists: ' + JSON.stringify(res.body));
      assert.strictEqual(await platform.getUserCore(GHOST), CORE_B,
        'the original owner routing row must survive (no hijack)');
    });

    it('[MCUC4] deleting a user frees its name on every core', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const uname = 'mcucdel' + cuid.slug().toLowerCase();
      const user = new User({
        username: uname,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(user, true);
      // Simulate the registration-time claim (insertOne alone writes no row).
      await platform.setUserCore(uname, CORE_A);
      assert.strictEqual((await request.get('/reg/' + uname + '/check_username')).body.reserved, true);

      await usersRepository.deleteOne(user.id, uname);
      assert.strictEqual(await platform.getUserCore(uname), null,
        'routing row must be gone after delete');
      assert.strictEqual((await request.get('/reg/' + uname + '/check_username')).body.reserved, false,
        'the freed name must read available again');
    });

    it('[MCUC5] changeUsername to a cross-core-held name is rejected, victim row intact', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const uname = 'mcucren' + cuid.slug().toLowerCase();
      const user = new User({
        username: uname,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(user, true);
      createdUsers.push({ id: user.id, username: uname });
      await platform.setUserCore(uname, CORE_A);
      const victim = 'mcucvictim' + cuid.slug().toLowerCase();
      await platform.setUserCore(victim, CORE_B); // hosted elsewhere

      await assert.rejects(
        usersRepository.changeUsername(user.id, uname, victim, 'test-access'),
        (err) => err && err.id === 'item-already-exists',
        'renaming to a name hosted on another core must be rejected');
      assert.strictEqual(await platform.getUserCore(victim), CORE_B,
        'the victim routing row must be untouched');
      // The renamer keeps its original name/routing.
      assert.strictEqual(await platform.getUserCore(uname), CORE_A);
    });

    it('[MCUC6] reconcileUserCoreMap deletes stale self-rows and heals missing ones, never touching other cores', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      // Missing self-row: a live local user with no routing row (insertOne
      // writes none).
      const live = 'mcucheal' + cuid.slug().toLowerCase();
      const user = new User({
        username: live,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(user, true);
      createdUsers.push({ id: user.id, username: live });
      // Stale self-row: points at self, no local user.
      const stale = 'mcucstale' + cuid.slug().toLowerCase();
      await platform.setUserCore(stale, CORE_A);
      // Foreign row: points at another core; must be left alone.
      const foreign = 'mcucforeign' + cuid.slug().toLowerCase();
      await platform.setUserCore(foreign, CORE_B);

      const summary = await usersRepository.reconcileUserCoreMap(false, { settleMs: 0 });

      assert.strictEqual(await platform.getUserCore(stale), null, 'stale self-row deleted');
      assert.strictEqual(await platform.getUserCore(live), CORE_A, 'missing self-row healed');
      assert.strictEqual(await platform.getUserCore(foreign), CORE_B, 'foreign row untouched');
      assert.ok(summary.deleted.length >= 1 && summary.healed.length >= 1);
    });

    it('[MCUC7] reconcileUserCoreMap reports a locally-owned name routed to another core as a conflict, in both dry-run and apply, and never clobbers it', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      // A live local user whose routing row (wrongly) points at another core.
      const name = 'mcucconflict' + cuid.slug().toLowerCase();
      const user = new User({
        username: name,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(user, true);
      createdUsers.push({ id: user.id, username: name });
      await platform.setUserCore(name, CORE_B); // owned locally, routed elsewhere

      // Dry-run: named as a conflict, NOT counted as a heal; nothing written.
      const dry = await usersRepository.reconcileUserCoreMap(true, { settleMs: 0 });
      assert.ok(dry.conflicts.some((c) => c.username === name && c.coreId === CORE_B),
        'the conflict is named in the dry-run summary');
      assert.ok(!dry.healed.includes(platform.hashFor('username', name)),
        'a conflict is never counted as a heal');
      assert.strictEqual(await platform.getUserCore(name), CORE_B, 'dry-run wrote nothing');

      // Apply: still a conflict; the foreign claim is left intact.
      const applied = await usersRepository.reconcileUserCoreMap(false, { settleMs: 0 });
      assert.ok(applied.conflicts.some((c) => c.username === name && c.coreId === CORE_B),
        'the conflict is named in the apply summary too');
      assert.strictEqual(await platform.getUserCore(name), CORE_B,
        'apply never overwrites another core\'s claim');
    });

    it('[MCUC9] reconcileUserCoreMap keeps the row of a registration that completes while it settles', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      // One local user of its own: with an empty users index the pass refuses
      // to delete anything (its empty-index guard), whatever ran before.
      const keeper = 'mcuckeep' + cuid.slug().toLowerCase();
      const keeperUser = new User({
        username: keeper,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(keeperUser, true);
      createdUsers.push({ id: keeperUser.id, username: keeper });
      // In flight: the routing row is claimed, the user is not indexed yet.
      const inFlight = 'mcucflight' + cuid.slug().toLowerCase();
      await platform.setUserCore(inFlight, CORE_A);
      // Really stale: claimed, never registered.
      const stale = 'mcucabandon' + cuid.slug().toLowerCase();
      await platform.setUserCore(stale, CORE_A);

      for (const dryRun of [true, false]) {
        // The apply run settles long enough for the registration below (password hash included)
        // to land inside the window on a loaded machine.
        const run = usersRepository.reconcileUserCoreMap(dryRun, { settleMs: dryRun ? 400 : 3000 });
        if (!dryRun) {
          // The registration indexes its user while the run settles.
          await new Promise((resolve) => setTimeout(resolve, 100));
          const user = new User({
            username: inFlight,
            email: charlatan.Internet.email(),
            password: 'testpassword',
            appId: 'test-app'
          });
          await usersRepository.insertOne(user, true);
          createdUsers.push({ id: user.id, username: inFlight });
        }
        const summary = await run;
        const inFlightToken = platform.hashFor('username', inFlight);
        const staleToken = platform.hashFor('username', stale);
        assert.ok(summary.deleted.includes(staleToken), 'the abandoned row is deleted, dryRun ' + dryRun);
        if (dryRun) {
          assert.ok(summary.deleted.includes(inFlightToken), 'still unowned when the dry run settled');
        } else {
          assert.ok(!summary.deleted.includes(inFlightToken), 'the row of the registration is not deleted');
          assert.ok(summary.inFlight.includes(inFlightToken), 'and reported as kept');
        }
      }
      assert.strictEqual(await platform.getUserCore(inFlight), CORE_A, 'the registered name keeps its routing');
      assert.strictEqual(await platform.getUserCore(stale), null, 'the abandoned row is gone');
    });

    it('[MCUR1] reconcileUserCoreMap releases the email row a stale self-name owns before its routing row, never another core\'s or another name\'s', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      // A registration that died before indexing its user: claim and email row only.
      const stale = 'mcurstale' + cuid.slug().toLowerCase();
      const staleEmail = stale + '@example.com';
      await platform.setUserCore(stale, CORE_A);
      assert.ok(await platform.setUserUniqueFieldIfNotExists(stale, 'email', staleEmail));
      // The same shape on another core: its rows are that core's.
      const foreign = 'mcurforeign' + cuid.slug().toLowerCase();
      const foreignEmail = foreign + '@example.com';
      await platform.setUserCore(foreign, CORE_B);
      assert.ok(await platform.setUserUniqueFieldIfNotExists(foreign, 'email', foreignEmail));
      // A live account of this core.
      const live = new User({ username: 'mcurlive' + cuid.slug().toLowerCase(), email: charlatan.Internet.email(), password: 'testpassword' });
      await usersRepository.insertOne(live);
      createdUsers.push({ id: live.id, username: live.username });
      await platform.setUserCore(live.username, CORE_A);

      const dry = await usersRepository.reconcileUserCoreMap(true, { settleMs: 0 });
      assert.ok(dry.platformRowsReleased >= 1, JSON.stringify(dry));
      assert.notStrictEqual(await platform.getUniqueValueOwner('email', staleEmail), null, 'the dry run writes nothing');
      assert.strictEqual(await platform.getUserCore(stale), CORE_A);

      const token = platform.hashFor('username', stale);
      const order = [];
      const originalRows = platform.deleteUserRowsByPreHashedUsername;
      const originalCore = platform.deleteUserCoreByPreHashedUsername;
      platform.deleteUserRowsByPreHashedUsername = async function (t, ...rest) { if (t === token) order.push('rows'); return await originalRows.call(this, t, ...rest); };
      platform.deleteUserCoreByPreHashedUsername = async function (t, ...rest) { if (t === token) order.push('routing'); return await originalCore.call(this, t, ...rest); };
      try {
        await usersRepository.reconcileUserCoreMap(false, { settleMs: 0 });
      } finally {
        delete platform.deleteUserRowsByPreHashedUsername;
        delete platform.deleteUserCoreByPreHashedUsername;
      }
      assert.deepStrictEqual(order, ['rows', 'routing'], 'the rows go while the claim still holds the name');
      assert.strictEqual(await platform.getUniqueValueOwner('email', staleEmail), null, 'the stale name\'s email is free');
      assert.strictEqual(await platform.getUserCore(stale), null);
      assert.strictEqual(await platform.getUniqueValueOwner('email', foreignEmail), platform.hashFor('username', foreign), 'another core\'s rows untouched');
      assert.strictEqual(await platform.getUserCore(foreign), CORE_B);
      assert.strictEqual(await platform.getUniqueValueOwner('email', live.email), platform.hashFor('username', live.username), 'another name\'s rows untouched');
    });

    it('[MCUR2] an unfinished registration whose name another core holds now: its local data is erased, the platform rows are kept', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const accountStorage = usersRepository.userAccountStorage;
      const uname = 'mcurcrash' + cuid.slug().toLowerCase();
      const email = uname + '@example.com';
      await platform.setUserCore(uname, CORE_A);
      // The process dies right before the password write: nothing is undone.
      const user = new User({ username: uname, email, password: 'testpassword', appId: 'test-app' });
      const originalAdd = accountStorage.addPasswordHash;
      accountStorage.addPasswordHash = async () => { throw new Error('simulated process death'); };
      usersRepository.compensateFailedInsert = async () => {};
      try {
        await assert.rejects(usersRepository.insertOne(user, true), /simulated process death/);
      } finally {
        accountStorage.addPasswordHash = originalAdd;
        delete usersRepository.compensateFailedInsert;
      }
      createdUsers.push({ id: user.id, username: uname });
      // The name is another core's since.
      await platform.setUserCore(uname, CORE_B);

      const s = await usersRepository.reconcileUnfinishedRegistrations({ apply: true, userIds: [user.id], graceSeconds: 0, settleMs: 0 });
      assert.strictEqual(s.noPassword.find((c) => c.userId === user.id)?.status, 'repaired', JSON.stringify(s.noPassword));
      assert.ok(await usersRepository.usersIndex.getUsername(user.id) == null, 'the local account is gone');
      assert.strictEqual(await platform.getUserCore(uname), CORE_B, 'the other core keeps the name');
      assert.strictEqual(await platform.getUniqueValueOwner('email', email), platform.hashFor('username', uname), 'and its platform rows');
    });

    it('[MCUC8] a registration whose user insert fails after validation leaves no name claim behind', async function () {
      const { getUsersRepository } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const uname = 'mcucleak' + cuid.slug().toLowerCase();
      const email = 'mcucleak-' + cuid.slug().toLowerCase() + '@example.com';
      const intruder = 'mcucintruder' + cuid.slug().toLowerCase();
      // Keep the registration on self (no forward to CORE_B).
      await seedCore(CORE_B, { hosting: 'us-east-1', available: false });
      const realUpdateUser = platform.updateUser;
      let intruded = false;
      try {
        // Another account takes the address after validation reserved it and
        // before the user insert writes it, so the insert's platform write fails.
        platform.updateUser = async function (username, operations) {
          if (username === uname && !intruded) {
            intruded = true;
            await platform.setUserUniqueField(intruder, 'email', email);
          }
          return realUpdateUser.call(this, username, operations);
        };
        const res = await request.post('/users').send({
          appId: 'test-app',
          username: uname,
          email,
          password: 'testpassword',
          hosting: 'us-east-1',
          insurancenumber: charlatan.Number.number(3)
        });
        assert.strictEqual(intruded, true, 'the user insert ran after validation');
        assert.strictEqual(res.status, 409, JSON.stringify(res.body));
        delete platform.updateUser;

        assert.strictEqual(await platform.getUserCore(uname), null, 'the name claim is released');
        assert.strictEqual(await platform.getUsersUniqueField('email', email), platform.hashFor('username', intruder),
          'the other account keeps its address');

        const retry = await request.post('/users').send({
          appId: 'test-app',
          username: uname,
          email: 'mcucretry-' + cuid.slug().toLowerCase() + '@example.com',
          password: 'testpassword',
          hosting: 'us-east-1',
          insurancenumber: charlatan.Number.number(3)
        });
        assert.strictEqual(retry.status, 201, 'the name is free to register again: ' + JSON.stringify(retry.body));
        createdUsers.push({ id: await usersRepository.getUserIdForUsername(uname), username: uname });
        assert.strictEqual(await platform.getUserCore(uname), CORE_A);
      } finally {
        delete platform.updateUser;
        await platform.deleteUserUniqueField('email', email);
        await seedCore(CORE_B, { hosting: 'us-east-1' });
      }
    });
  });

  // ----------------------------------------------------------------
  // 2. /reg/cores multi-core: lookup returns correct core URL
  // ----------------------------------------------------------------
  describe('[MC02] GET /reg/cores multi-core', function () {
    let testUser;
    let request;

    before(async function () {
      await setupMultiCore(CORE_A);

      const app = getApplication(true);
      await app.initiate();
      await require('../src/methods/auth/register.ts').default(app.api);
      request = await listeningAgent(app.expressApp);

      // Seed user directly via usersRepository (avoid full HTTP registration)
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      testUser = 'mc02u' + cuid.slug().toLowerCase();
      const user = new User({
        username: testUser,
        email: charlatan.Internet.email(),
        password: 'testpassword',
        appId: 'test-app'
      });
      await usersRepository.insertOne(user, true);

      // Set user-core mapping to core-b
      await platform.setUserCore(testUser, CORE_B);
    });

    after(restoreSingleCore);

    it('[MC02A] must return the correct core URL for a mapped user', async function () {
      const res = await request.get('/reg/cores')
        .query({ username: testUser });
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.core);
      assert.strictEqual(res.body.core.url, buildCoreUrl(CORE_B));
    });

    it('[MC02B] must return error for unknown username', async function () {
      const res = await request.get('/reg/cores')
        .query({ username: 'nonexistent' + cuid.slug() });
      assert.strictEqual(res.status, 404);
    });

    it('[MC02C] by email: the core URL of the account holding the address, never an endpoint naming it', async function () {
      const email = testUser + '@mc02.example';
      await platform.setUserUniqueField(testUser, 'email', email);
      try {
        const res = await request.get('/reg/cores').query({ email });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.core.url, buildCoreUrl(CORE_B));
        assert.ok(!JSON.stringify(res.body).includes(testUser), JSON.stringify(res.body));
      } finally {
        await platform.deleteUserUniqueField('email', email);
      }
    });

    it('[DLRC1] answers 503 instead of an unusable url, or this core\'s own url, for an account of another core', async function () {
      const email = testUser + '@dlrc1.example';
      await platform.setUserUniqueField(testUser, 'email', email);
      await require('../src/routes/reg/emailLookupBudget.ts').clear();
      try {
        for (const url of ['', 'null/', buildCoreUrl(CORE_A)]) {
          platform.coreIdToUrl = function (id) {
            return id === CORE_B ? url : Object.getPrototypeOf(platform).coreIdToUrl.call(platform, id);
          };
          for (const query of [{ username: testUser }, { email }]) {
            const res = await request.get('/reg/cores').query(query);
            assert.strictEqual(res.status, 503, JSON.stringify({ url, query, body: res.body }));
            assert.strictEqual(res.body.error.id, 'api-unavailable');
            assert.strictEqual(res.body.core, undefined);
          }
        }
        delete platform.coreIdToUrl;
        const ok = await request.get('/reg/cores').query({ username: testUser });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.core.url, buildCoreUrl(CORE_B));
      } finally {
        delete platform.coreIdToUrl;
        await platform.deleteUserUniqueField('email', email);
      }
    });
  });

  // ----------------------------------------------------------------
  // 2b. email→username recovery (hashed): non-home core redirects to the
  //     user's home core (which reverse-resolves the HMAC token locally).
  // ----------------------------------------------------------------
  describe('[MC24] email→username recovery (hashed)', function () {
    let request;
    let recEmail;

    before(async function () {
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B);

      const app = getApplication(true);
      await app.initiate();
      request = await listeningAgent(app.expressApp);

      // Seed a user whose home core is CORE_B. The unique email row + the
      // user-core mapping are written through the hashing layer so the
      // recovery lookup (which also hashes) matches. No local user is
      // created here — the recovery MUST redirect, not resolve locally.
      const recUser = 'mc17u' + cuid.slug().toLowerCase();
      recEmail = recUser + '@mc17.example.com';
      await platform.setUserUniqueField(recUser, 'email', recEmail);
      await platform.setUserCore(recUser, CORE_B);
    });

    after(restoreSingleCore);

    it('[MC17A] must 307-redirect email→username to the home core', async function () {
      const res = await request
        .get('/reg/' + encodeURIComponent(recEmail) + '/username')
        .redirects(0);
      assert.strictEqual(res.status, 307);
      assert.ok(res.headers.location && res.headers.location.includes(CORE_B),
        'Location must point at the home core: ' + res.headers.location);
      assert.ok(res.body.server && res.body.server.includes(CORE_B),
        'JSON body must carry the home-core URL: ' + JSON.stringify(res.body));
    });

    it('[MC17B] same redirect for the deprecated /uid alias', async function () {
      const res = await request
        .get('/reg/' + encodeURIComponent(recEmail) + '/uid')
        .redirects(0);
      assert.strictEqual(res.status, 307);
      assert.ok(res.headers.location && res.headers.location.endsWith('/uid'),
        'Location must target the /uid path: ' + res.headers.location);
    });

    it('[MC17C] unknown email returns 404', async function () {
      const res = await request.get('/reg/nobody-' + cuid.slug() + '@x.com/username');
      assert.strictEqual(res.status, 404);
    });
  });

  // ----------------------------------------------------------------
  // 2c. Legacy redirects never point at a core whose address is unknown,
  //     and the admin listing of a core's users names one core exactly.
  // ----------------------------------------------------------------
  describe('[MCCU] legacy routes and core addresses', function () {
    let request;
    let recEmail;
    let recUser;
    const ADMIN_KEY = 'some_key_yo';

    // What coreIdToUrl answers for core-b while a test runs: '' (invalid id),
    // 'null/' (no url at all) or this core's own url (unknown peer url).
    function stubCoreBUrl (url) {
      platform.coreIdToUrl = function (id) {
        return id === CORE_B ? url : Object.getPrototypeOf(platform).coreIdToUrl.call(platform, id);
      };
    }

    before(async function () {
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B);
      const app = getApplication(true);
      await app.initiate();
      request = await listeningAgent(app.expressApp);
      recUser = 'mccu' + cuid.slug().toLowerCase();
      recEmail = recUser + '@mccu.example.com';
      await platform.setUserUniqueField(recUser, 'email', recEmail);
      await platform.setUserCore(recUser, CORE_B);
      // MCCU1 makes several email lookups from one address.
      await require('../src/routes/reg/emailLookupBudget.ts').clear();
    });

    afterEach(function () { delete platform.coreIdToUrl; });
    after(restoreSingleCore);

    it('[MCCU1] the email lookup and /reg/:uid/server answer 503 instead of a redirect when the home core has no usable url', async function () {
      for (const url of ['', 'null/', buildCoreUrl(CORE_A)]) {
        stubCoreBUrl(url);
        for (const path of ['/username', '/uid']) {
          const res = await request.get('/reg/' + encodeURIComponent(recEmail) + path).redirects(0);
          assert.strictEqual(res.status, 503, JSON.stringify({ url, path, body: res.body }));
          assert.strictEqual(res.headers.location, undefined);
          assert.strictEqual(res.body.error.id, 'api-unavailable');
        }
        const get = await request.get('/reg/' + recUser + '/server').redirects(0);
        assert.strictEqual(get.status, 503, JSON.stringify({ url, body: get.body }));
        assert.strictEqual(get.headers.location, undefined);
        const post = await request.post('/reg/' + recUser + '/server');
        assert.strictEqual(post.status, 503, JSON.stringify({ url, body: post.body }));
        assert.strictEqual(post.body.server, undefined);
      }
      // A usable url still redirects.
      delete platform.coreIdToUrl;
      const ok = await request.get('/reg/' + recUser + '/server').redirects(0);
      assert.strictEqual(ok.status, 302);
      assert.ok(ok.headers.location.startsWith(buildCoreUrl(CORE_B)), ok.headers.location);
    });

    it('[MCCU2] /reg/admin/servers/:serverName/users matches a core by its id, url or host exactly, never by a fragment', async function () {
      const list = async (name) => {
        const res = await request.get('/reg/admin/servers/' + encodeURIComponent(name) + '/users').set('Authorization', ADMIN_KEY);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return res.body.users.map((u) => u.username);
      };
      const coreBUsers = await list(CORE_B);
      assert.ok(coreBUsers.length >= 1, 'core-b holds the seeded account');
      // The url as GET /reg/admin/servers lists it, without the final slash, its host.
      assert.deepStrictEqual(await list(buildCoreUrl(CORE_B)), coreBUsers);
      assert.deepStrictEqual(await list(buildCoreUrl(CORE_B).replace(/\/$/, '')), coreBUsers);
      assert.deepStrictEqual(await list(CORE_B + '.' + DOMAIN), coreBUsers);
      // A fragment of a core url names no core: of core-b's alone, or of every core's.
      for (const fragment of ['ore-b', 'b.' + DOMAIN, DOMAIN, 'https', 'core-']) {
        assert.deepStrictEqual(await list(fragment), [], fragment);
      }
    });
  });

  // ----------------------------------------------------------------
  // 3. /reg/hostings multi-core: regions with availability
  // ----------------------------------------------------------------
  describe('[MC03] GET /reg/hostings multi-core', function () {
    let request;

    before(async function () {
      await setupMultiCore(CORE_A, {
        hostings: {
          regions: {
            'north-america': {
              name: 'North America',
              zones: {
                'us-east': {
                  name: 'US East',
                  hostings: {
                    'us-east-1': { name: 'US East 1' },
                    'us-west-1': { name: 'US West 1' }
                  }
                }
              }
            }
          }
        }
      });
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      // No cores in us-west-1

      const app = getApplication(true);
      await app.initiate();
      await require('../src/methods/auth/register.ts').default(app.api);
      request = await listeningAgent(app.expressApp);
    });

    after(restoreSingleCore);

    it('[MC03A] must return hostings with availability from PlatformDB', async function () {
      const res = await request.get('/reg/hostings');
      assert.strictEqual(res.status, 200);
      const regions = res.body.regions;
      assert.ok(regions['north-america']);
      const hostings = regions['north-america'].zones['us-east'].hostings;

      // us-east-1: core-a (self) + core-b → available
      assert.strictEqual(hostings['us-east-1'].available, true);
      assert.ok(hostings['us-east-1'].availableCore, 'must have availableCore URL');
      // Slash-terminated (matches serviceInfo.{register,api,access} convention)
      assert.ok(hostings['us-east-1'].availableCore.endsWith('/'),
        `availableCore must be slash-terminated, got ${hostings['us-east-1'].availableCore}`);

      // us-west-1: no cores → not available
      assert.strictEqual(hostings['us-west-1'].available, false);
      assert.strictEqual(hostings['us-west-1'].availableCore, '');
    });
  });

  // ----------------------------------------------------------------
  // 4. /reg/access has no REDIRECTED outcome: a request stays on the core
  //    that created it
  // ----------------------------------------------------------------
  describe('[MC04] /reg/access REDIRECTED is refused', function () {
    let request;

    before(async function () {
      const app = getApplication(true);
      await app.initiate();
      request = await listeningAgent(app.expressApp);
    });

    afterEach(async () => {
      await accessState.clear();
    });

    it('[MC04D] a REDIRECTED post is refused with 400 and the request stays pending; no outcome stores a redirectUrl', async function () {
      const createRes = await request.post('/reg/access')
        .send({
          requestingAppId: 'test-app',
          requestedPermissions: [{ streamId: 'diary', level: 'read' }]
        });
      assert.strictEqual(createRes.status, 201, JSON.stringify(createRes.body));
      const key = createRes.body.key;

      const redirectUrl = buildCoreUrl(CORE_B) + 'reg/access/' + key;
      for (const body of [{ status: 'REDIRECTED', redirectUrl }, { status: 'REDIRECTED' }]) {
        const res = await request.post('/reg/access/' + key).send(body);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters');
      }
      const poll = await request.get('/reg/access/' + key);
      assert.strictEqual(poll.status, 201);
      assert.strictEqual(poll.body.status, 'NEED_SIGNIN');
      assert.ok(!('redirectUrl' in poll.body), JSON.stringify(poll.body));
      assert.ok(!('redirectUrl' in await accessState.get(key)), 'nothing stored');

      // an outcome post carrying a redirectUrl does not store it either
      const refused = await request.post('/reg/access/' + key)
        .send({ status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no', redirectUrl });
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
      assert.ok(!('redirectUrl' in refused.body));
      assert.ok(!('redirectUrl' in await accessState.get(key)), 'not an updatable field');
    });
  });

  // ----------------------------------------------------------------
  // 5. selectCoreForRegistration: load balancing
  // ----------------------------------------------------------------
  describe('[MC05] selectCoreForRegistration', function () {
    beforeEach(async function () {
      await setupMultiCore(CORE_A);
    });

    after(restoreSingleCore);

    it('[MC05A] must return core with fewest users', async function () {
      // Use unique core IDs to avoid interference from other tests
      const cb = 'mc05a-b';
      const cc = 'mc05a-c';
      await seedCore(cb, { hosting: 'mc05-hosting' });
      await seedCore(cc, { hosting: 'mc05-hosting' });
      // core-a (self): many users from other tests; cb: 1 user; cc: 0 users
      await platform.setUserCore('mc05u1', cb);

      const selected = await platform.selectCoreForRegistration('mc05-hosting');
      assert.strictEqual(selected, cc, 'should pick core with 0 users');
    });

    it('[MC05B] must filter by hosting', async function () {
      const cb = 'mc05b-east';
      const cc = 'mc05b-west';
      await seedCore(cb, { hosting: 'mc05b-east-h' });
      await seedCore(cc, { hosting: 'mc05b-west-h' });

      const selected = await platform.selectCoreForRegistration('mc05b-west-h');
      assert.strictEqual(selected, cc, 'should pick core in target hosting');
    });

    it('[MC05C] refuses a hosting no core serves, never falling back to this core', async function () {
      await seedCore('mc05c-b', { hosting: 'mc05c-east' });

      await assert.rejects(platform.selectCoreForRegistration('mc05c-nonexistent'),
        { id: 'invalid-parameters-format', httpStatus: 400, data: { param: 'hosting', reason: 'hosting-unknown' } });
    });

    it('[MC05E] refuses a hosting whose cores are all unavailable', async function () {
      await seedCore('mc05e-b', { hosting: 'mc05e-h', available: false });

      await assert.rejects(platform.selectCoreForRegistration('mc05e-h'),
        { id: 'invalid-parameters-format', data: { param: 'hosting', reason: 'hosting-unavailable' } });
    });

    it('[MC05G] cores without core:hosting are the hosting `default` (hostings configured): selected by load', async function () {
      await setupMultiCore(CORE_A, { hostings: { regions: { r: { zones: { z: { hostings: { default: { name: 'Default' } } } } } } } });
      await seedCore('mc05g-b', { hosting: null });
      await seedCore('mc05g-c', {});
      await platform.setUserCore('mc05gu1', 'mc05g-b');
      assert.strictEqual(await platform.selectCoreForRegistration('default'), 'mc05g-c');
    });

    it('[MC05H] no hostings configured: `default` (the only key listed) stands for any core', async function () {
      await seedCore('mc05h-b', { hosting: 'mc05h-elsewhere' });
      for (const info of await getPlatformDB().getAllCoreInfos()) {
        if (info.id !== 'mc05h-b') await getPlatformDB().setCoreInfo(info.id, { ...info, available: false });
      }
      assert.strictEqual(await platform.selectCoreForRegistration('default'), 'mc05h-b');
    });

    it('[MC05F] without a hosting asked, any available core (this one by default) is kept', async function () {
      // Every other core unavailable: this core is the only candidate.
      for (const info of await getPlatformDB().getAllCoreInfos()) {
        if (info.id !== CORE_A) await getPlatformDB().setCoreInfo(info.id, { ...info, available: false });
      }
      assert.strictEqual(await platform.selectCoreForRegistration(null), CORE_A);
      assert.strictEqual(await platform.selectCoreForRegistration(''), CORE_A);
    });

    it('[MC05D] single-core always returns self', async function () {
      config.injectTestConfig({
        dnsLess: { isActive: true },
        core: { isSingleCore: true }
      });
      config.set('core:isSingleCore', true);
      const selected = await platform.selectCoreForRegistration(null);
      assert.strictEqual(selected, platform.coreId);
    });
  });

  // ----------------------------------------------------------------
  // 6. Core availability
  // ----------------------------------------------------------------
  describe('[MC06] core availability', function () {
    const MC06_CORE = 'mc06-peer';
    const MC06_HOSTING = 'mc06-hosting';

    before(async function () {
      await setupMultiCore(CORE_A);
      await seedCore(MC06_CORE, { hosting: MC06_HOSTING });
    });

    after(restoreSingleCore);

    it('[MC06A] must exclude unavailable core from registration selection', async function () {
      await getPlatformDB().setCoreInfo(MC06_CORE, {
        id: MC06_CORE,
        hosting: MC06_HOSTING,
        available: false
      });

      // Its only core unavailable, the hosting takes no account (never this
      // core of another hosting).
      await assert.rejects(platform.selectCoreForRegistration(MC06_HOSTING),
        { id: 'invalid-parameters-format', data: { param: 'hosting', reason: 'hosting-unavailable' } },
        'should not select unavailable core');
    });
  });

  // ----------------------------------------------------------------
  // 7. /system/admin/cores
  // ----------------------------------------------------------------
  describe('[MC07] GET /system/admin/cores', function () {
    let request;

    before(async function () {
      // auth:adminAccessKey is 'some_key_yo' in test-config.yml
      await setupMultiCore(CORE_A);
      // A row of another core: fingerprints of the expected shape are listed, anything else is left out.
      await seedCore(CORE_B, { hosting: 'us-east-1', release: '9.9.9', secretFingerprints: { 'auth.adminAccessKey': 'abcd1234', 'cluster.peerKey': 'NOT HEX!', 'other.key': '12345678' } });
      await platform.setUserCore('mc07alice', CORE_A);
      await platform.setUserCore('mc07bob', CORE_A);
      await platform.setUserCore('mc07carol', CORE_B);

      const app = getApplication(true);
      await app.initiate();
      // Register system methods (not done by initiate — done by server.registerApiMethods)
      await require('../src/methods/system.ts').default(app.systemAPI, app.api);
      request = await listeningAgent(app.expressApp);
    });

    after(restoreSingleCore);

    it('[MC07A] must list cores with user counts', async function () {
      const adminToken = 'some_key_yo';
      const res = await request.get('/system/admin/cores')
        .set('Authorization', adminToken);
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.cores));
      assert.ok(res.body.cores.length >= 2, 'should have at least 2 cores');

      const coreAInfo = res.body.cores.find(c => c.id === CORE_A);
      const coreBInfo = res.body.cores.find(c => c.id === CORE_B);
      assert.ok(coreAInfo, 'core-a must be listed');
      assert.ok(coreBInfo, 'core-b must be listed');
      // User counts include mc07-prefixed users mapped to each core
      assert.ok(coreAInfo.userCount >= 2, 'core-a should have >= 2 users');
      assert.ok(coreBInfo.userCount >= 1, 'core-b should have >= 1 user');
      assert.strictEqual(coreAInfo.url, buildCoreUrl(CORE_A));
      assert.strictEqual(coreBInfo.url, buildCoreUrl(CORE_B));
    });

    it('[MCNC1] lists each core\'s node certificate end of validity and whether it holds the cluster CA (null / false when the row does not say)', async function () {
      const notAfter = Date.now() + 30 * 24 * 3600 * 1000;
      await seedCore('core-mcnc', { nodeCertNotAfter: notAfter, caHolder: true, caUrl: 'https://core-mcnc.example.org' });
      try {
        const res = await request.get('/system/admin/cores').set('Authorization', 'some_key_yo');
        assert.strictEqual(res.status, 200);
        const listed = res.body.cores.find(c => c.id === 'core-mcnc');
        assert.strictEqual(listed.nodeCertNotAfter, notAfter);
        assert.strictEqual(listed.caHolder, true);
        const coreBInfo = res.body.cores.find(c => c.id === CORE_B);
        assert.strictEqual(coreBInfo.nodeCertNotAfter, null);
        assert.strictEqual(coreBInfo.caHolder, false);
      } finally {
        const db = getPlatformDB();
        if (typeof db.deleteCoreInfo === 'function') await db.deleteCoreInfo('core-mcnc');
      }
    });

    it('[DLAC1] lists a core that joined moments ago (no dns.domain, not in this core\'s URL cache yet) with its URL, never this core\'s', async function () {
      config.injectTestConfig({ dnsLess: { isActive: false }, core: { id: CORE_A, ip: '10.0.0.1', hosting: 'us-east-1', available: true } });
      try {
        assert.strictEqual(platform.domain, null);
        await seedCore('core-dlac', { url: 'https://core-dlac.example.org/' });
        const res = await request.get('/system/admin/cores').set('Authorization', 'some_key_yo');
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.cores.find((c) => c.id === 'core-dlac').url, 'https://core-dlac.example.org/');
        assert.strictEqual(res.body.cores.find((c) => c.id === CORE_A).url, buildCoreUrl(CORE_A));
      } finally {
        const db = getPlatformDB();
        if (typeof db.deleteCoreInfo === 'function') await db.deleteCoreInfo('core-dlac');
        else await seedCore('core-dlac', { available: false });
        await setupMultiCore(CORE_A);
      }
    });

    it('[MC07B] lists the fingerprints of each core\'s secrets (keyed by the secret itself, never a value, only for a secret strong enough) and its release', async function () {
      const { secretFingerprint, fingerprintable } = require('business/src/platformConfig/secretFingerprints.ts');
      const res = await request.get('/system/admin/cores').set('Authorization', 'some_key_yo');
      assert.strictEqual(res.status, 200);
      const coreAInfo = res.body.cores.find(c => c.id === CORE_A);
      const coreBInfo = res.body.cores.find(c => c.id === CORE_B);
      // This core registered itself: its own secrets. The test admin key is
      // too short for the production rule: a guess of it would be tested
      // offline at once, so no fingerprint is published for it.
      assert.strictEqual(coreAInfo.secretFingerprints['auth.adminAccessKey'], undefined);
      const filesSecret = config.get('auth:filesReadTokenSecret');
      assert.strictEqual(coreAInfo.secretFingerprints['auth.filesReadTokenSecret'],
        fingerprintable(filesSecret) ? secretFingerprint(filesSecret, 'auth.filesReadTokenSecret') : undefined);
      assert.strictEqual(typeof coreAInfo.release, 'string');
      assert.ok(!JSON.stringify(res.body).includes('some_key_yo'), 'no secret value');
      assert.deepStrictEqual(coreBInfo.secretFingerprints, { 'auth.adminAccessKey': 'abcd1234' });
      assert.strictEqual(coreBInfo.release, '9.9.9');
    });

    it('[MC07D] says whether each core holds a core.secretsKey, and which cores publish the same key check (never a key)', async function () {
      await seedCore(CORE_B, { hosting: 'us-east-1', release: '9.9.9', secretsKey: true, secretsKeyCheck: '0a1b2c3d' });
      await seedCore('core-mc07d', { secretsKey: true, secretsKeyCheck: '0a1b2c3d' });
      try {
        const res = await request.get('/system/admin/cores').set('Authorization', 'some_key_yo');
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const byId = Object.fromEntries(res.body.cores.map((c) => [c.id, c]));
        assert.strictEqual(byId[CORE_B].secretsKey, true);
        assert.deepStrictEqual(byId[CORE_B].secretsKeySharedWith, ['core-mc07d']);
        assert.deepStrictEqual(byId['core-mc07d'].secretsKeySharedWith, [CORE_B]);
        assert.strictEqual(typeof byId[CORE_A].secretsKey, 'boolean');
        assert.ok(!JSON.stringify(res.body).includes('secretsKeyCheck'), 'the check itself is not answered');
      } finally {
        const db = getPlatformDB();
        if (typeof db.deleteCoreInfo === 'function') await db.deleteCoreInfo('core-mc07d');
        else await seedCore('core-mc07d', { available: false });
        await seedCore(CORE_B, { hosting: 'us-east-1', release: '9.9.9', secretFingerprints: { 'auth.adminAccessKey': 'abcd1234', 'cluster.peerKey': 'NOT HEX!', 'other.key': '12345678' } });
      }
    });

    it('[MC07C] the fingerprints are answered to `config:security` holders only: a viewer gets the list without them', async function () {
      const roles = require('business/src/admin/roles.ts');
      const sessions = require('business/src/admin/sessions.ts');
      const db = getPlatformDB();
      const userId = 'mc07viewer' + Date.now().toString(36);
      await roles.grantRole(db, userId, { role: 'viewer', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
      try {
        const { token } = await sessions.createAdminSession(db, { userId, homeCore: CORE_A, mfaAt: Date.now(), now: Date.now(), ttlMs: 60 * 60 * 1000 });
        const res = await request.get('/system/admin/cores').set('Authorization', 'AdminSession ' + token);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        const coreBInfo = res.body.cores.find(c => c.id === CORE_B);
        assert.ok(coreBInfo, 'listed');
        assert.deepStrictEqual(coreBInfo.secretFingerprints, {});
        assert.deepStrictEqual(coreBInfo.secretsKeySharedWith, []);
        assert.strictEqual(typeof coreBInfo.secretsKey, 'boolean');
        assert.strictEqual(coreBInfo.release, '9.9.9');
      } finally {
        await db.deletePlatformKv('admin-role/' + userId);
      }
    });
  });

  // ----------------------------------------------------------------
  // 8. coreIdToUrl derivation
  // ----------------------------------------------------------------
  describe('[MC08] coreIdToUrl', function () {
    before(async function () {
      await setupMultiCore(CORE_A);
    });

    after(restoreSingleCore);

    it('[MC08A] must derive URL from coreId + domain', function () {
      assert.strictEqual(platform.coreIdToUrl(CORE_B),
        'https://' + CORE_B + '.' + DOMAIN + '/');
    });

    it('[MC08B] must return own URL when no domain (single-core fallback)', function () {
      restoreSingleCore();
      const url = platform.coreIdToUrl('any-core');
      // In single-core mode with no domain, coreIdToUrl returns own coreUrl
      assert.notStrictEqual(url, 'https://any-core.' + DOMAIN);
    });
  });

  // ----------------------------------------------------------------
  // 9. Wrong-core middleware on /:username/*
  // ----------------------------------------------------------------
  describe('[MC09] wrong-core middleware', function () {
    let request;

    before(async function () {
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      const app = getApplication(true);
      await app.initiate();
      request = await listeningAgent(app.expressApp);
      // Reset the lazy platform cache so the middleware uses the freshly
      // re-initialized singleton (multi-core mode).
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
    });

    after(async function () {
      restoreSingleCore();
      // Restore the cached platform reference for subsequent test files.
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
    });

    it('[MC09A] must return 421 wrong-core when user is hosted on a different core', async function () {
      const username = 'mc09-other-' + cuid.slug();
      await platform.setUserCore(username, CORE_B);

      const res = await request.get('/' + username + '/events');
      assert.strictEqual(res.status, 421);
      assert.strictEqual(res.body.error.id, 'wrong-core');
      assert.strictEqual(res.body.error.coreUrl, buildCoreUrl(CORE_B));
      assert.match(res.body.error.message, new RegExp(username));
    });

    it('[MC09B] must let through requests for users hosted on this core', async function () {
      const username = 'mc09-self-' + cuid.slug();
      await platform.setUserCore(username, CORE_A);

      const res = await request.get('/' + username + '/events');
      // Either 401 (no auth) or some other downstream error — the only thing
      // we care about is that 421 is NOT returned.
      assert.notStrictEqual(res.status, 421);
    });

    it('[MC09C] must let through requests for unknown users (no PlatformDB mapping)', async function () {
      const username = 'mc09-unknown-' + cuid.slug();
      // No setUserCore call — user is not in PlatformDB at all.
      const res = await request.get('/' + username + '/events');
      // Existing 401/404 paths handle unknown users; the middleware must NOT
      // return 421.
      assert.notStrictEqual(res.status, 421);
    });

    it('[MC09D] must skip /reg and /system routes', async function () {
      // /reg/cores is mounted outside /:username/* so the middleware never sees it.
      const res = await request.get('/reg/cores').query({ username: 'nonexistent-' + cuid.slug() });
      // The /reg/cores handler returns 404 for unknown user, NOT 421.
      assert.notStrictEqual(res.status, 421);
    });

    it('[MC09F] an alias of an account of this core routes here; one held for another core is refused', async function () {
      const { getUsersRepository, User } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const uname = 'mc09f' + cuid.slug().toLowerCase();
      const user = new User({ username: uname, email: charlatan.Internet.email(), password: 'testpassword', appId: 'test-app' });
      await usersRepository.insertOne(user, true);
      try {
        await platform.setUserCore(uname, CORE_A);
        const alias = await usersRepository.mintAlias(uname, user.id);
        assert.strictEqual(await platform.getUserCore(alias), CORE_A, 'the alias name -> core row points here');
        const res = await request.get('/' + alias + '/events');
        assert.notStrictEqual(res.status, 421, JSON.stringify(res.body));
        const elsewhere = 'mc09fb' + cuid.slug().toLowerCase();
        await platform.setUserCore(elsewhere, CORE_B);
        assert.strictEqual(await usersRepository.reserveSpecificAlias(uname, user.id, elsewhere), false);
        assert.strictEqual(await platform.getUserCore(elsewhere), CORE_B, 'the other core keeps its row');
        const other = await request.get('/' + elsewhere + '/events');
        assert.strictEqual(other.status, 421, JSON.stringify(other.body));
        await platform.deleteUserCore(elsewhere);
      } finally {
        await usersRepository.deleteOne(user.id, uname);
      }
    });

    it('[MC09E] single-core mode must be a no-op', async function () {
      restoreSingleCore();
      // Re-init the application against single-core config.
      const app = getApplication(true);
      await app.initiate();
      const scRequest = await listeningAgent(app.expressApp);
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
      // Even if PlatformDB has the user mapped to CORE_B, single-core mode
      // must NOT return 421 — there is only one core.
      const username = 'mc09e-' + cuid.slug();
      await platform.setUserCore(username, CORE_B);
      const res = await scRequest.get('/' + username + '/events');
      assert.notStrictEqual(res.status, 421);
      // Restore multi-core for the rest of this describe block (after hook).
      await setupMultiCore(CORE_A);
      await seedCore(CORE_B, { hosting: 'us-east-1' });
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
    });
  });

  // ----------------------------------------------------------------
  // 10. Explicit core.url override (DNSless multi-core)
  // ----------------------------------------------------------------
  describe('[MC20] consent check on the auth-request accept', function () {
    // Where the server looks for the access behind the posted token is
    // decided by the platform mapping, never by the caller. This endpoint is
    // unauthenticated, so a caller-chosen destination would be an SSRF.
    after(restoreSingleCore);

    const OFFER = [
      { streamId: 'diary', level: 'read' },
      { streamId: 'weight', level: 'read' }
    ];
    const SIDECAR = { allowUserChoice: true, mandatory: ['diary'] };
    // A host the caller would love the server to contact on its behalf.
    const CALLER_SUPPLIED = 'https://attacker.example.net/';

    async function createAnnotatedRequest (request) {
      const res = await request.post('/reg/access').send({
        requestingAppId: 'test-app',
        requestedPermissions: OFFER,
        consent: SIDECAR
      });
      assert.strictEqual(res.status, 201);
      return res.body.key;
    }

    it('[MC20A] with no resolvable url for the user core, refuses without reaching out at all', async function () {
      await setupMultiCore(CORE_A);
      // No explicit url row AND no domain to derive one from, which is the
      // default install: `coreIdToUrl` then yields nothing usable.
      await getPlatformDB().setCoreInfo(CORE_B, {
        id: CORE_B, url: null, ip: null, ipv6: null, cname: null, hosting: 'us-east-1', available: true
      });
      // `coreIdToUrl` falls through cache -> dns domain -> `core:url`, so
      // BOTH of the latter must be absent for it to yield nothing. That is
      // the default install: neither the wizard nor the bootstrap sets one.
      // (The next setupMultiCore() replaces the test scope: no restore needed.)
      require('test-helpers').injectTestConfigSnapshot({ dns: { domain: null } });
      config.set('core:url', null);
      await platform._refreshCoreUrlCache();

      const app = getApplication(true);
      await app.initiate();
      const request = await listeningAgent(app.expressApp);
      const key = await createAnnotatedRequest(request);

      const username = 'mc20a-' + cuid.slug();
      await platform.setUserCore(username, CORE_B);

      const res = await request.post('/reg/access/' + key).send({
        status: 'ACCEPTED',
        username,
        token: 'some-token',
        apiEndpoint: CALLER_SUPPLIED
      });

      // Exactly `core-unresolvable`, which is only reachable on the branch
      // that returns BEFORE any request is made. Had the posted apiEndpoint
      // been used as the destination, this would have been reached and the
      // reason would be `core-unreachable` instead.
      assert.strictEqual(res.status, 503, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'consent-check-unavailable');
      assert.strictEqual(res.body.error.data.reason, 'core-unresolvable');
      // Not a bypass: the request is still open, not ACCEPTED.
      const pollRes = await request.get('/reg/access/' + key);
      assert.strictEqual(pollRes.body.status, 'NEED_SIGNIN');
    });

    it('[MC20C] a genuine hop to the user core that cannot answer is unavailable, not a bad grant', async function () {
      await setupMultiCore(CORE_A);
      const app = getApplication(true);
      await app.initiate();
      const request = await listeningAgent(app.expressApp);

      // Point CORE_B at this very server, so the check makes a REAL http
      // request. This server hosts the user on core-a, so its own
      // wrong-core middleware answers 421, which is precisely a core that
      // could not give a verdict.
      // A second socket on the SAME express app, only to learn a port the
      // check can really connect to. supertest does not expose its own.
      const socket = app.expressApp.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => {
        socket.once('listening', resolve);
        socket.once('error', reject);
      });
      socket.unref();
      const liveUrl = 'http://127.0.0.1:' + socket.address().port + '/';
      await getPlatformDB().setCoreInfo(CORE_B, {
        id: CORE_B, url: liveUrl, ip: null, ipv6: null, cname: null, hosting: 'us-east-1', available: true
      });
      await platform._refreshCoreUrlCache();
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();

      const key = await createAnnotatedRequest(request);
      const username = 'mc20c-' + cuid.slug();
      await platform.setUserCore(username, CORE_B);

      const res = await request.post('/reg/access/' + key).send({
        status: 'ACCEPTED',
        username,
        token: 'some-token',
        apiEndpoint: CALLER_SUPPLIED
      });

      assert.strictEqual(res.status, 503, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'consent-check-unavailable');
      assert.strictEqual(res.body.error.data.reason, 'core-unreachable');
      const pollRes = await request.get('/reg/access/' + key);
      assert.strictEqual(pollRes.body.status, 'NEED_SIGNIN');
      socket.close();
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
    });

    it('[MC20B] must take the local path when the platform hosts the user here', async function () {
      await setupMultiCore(CORE_A);
      const app = getApplication(true);
      await app.initiate();
      const request = await listeningAgent(app.expressApp);
      const key = await createAnnotatedRequest(request);

      const username = 'mc20b-' + cuid.slug();
      await platform.setUserCore(username, CORE_A); // this core

      const res = await request.post('/reg/access/' + key).send({
        status: 'ACCEPTED',
        username,
        token: 'no-such-token',
        apiEndpoint: CALLER_SUPPLIED
      });

      // Local: the token is resolved in process and simply does not exist,
      // which is the page's fault (400), NOT an unavailable check (503).
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'invalid-consent-grant');
      assert.strictEqual(res.body.error.data.reason, 'token-invalid');
    });
  });

  describe('[MC10] core.url override', function () {
    after(restoreSingleCore);

    it('[MC10A] coreIdToUrl must return the explicit URL when other core has core.url set', async function () {
      await setupMultiCore(CORE_A);

      // Simulate another core that registered with an explicit core.url
      // (e.g. https://api2.example.com — DNSless multi-core where DNS is
      // managed externally and FQDN is not derivable from {id}.{domain}).
      const explicitUrl = 'https://api2.example.com';
      await getPlatformDB().setCoreInfo(CORE_B, {
        id: CORE_B,
        url: explicitUrl,
        ip: null,
        ipv6: null,
        cname: null,
        hosting: 'us-east-1',
        available: true
      });
      // Refresh the in-memory cache that backs coreIdToUrl()
      await platform._refreshCoreUrlCache();

      // coreIdToUrl normalizes to slash-terminated form regardless of the
      // explicit value stored in PlatformDB.
      const url = platform.coreIdToUrl(CORE_B);
      assert.strictEqual(url, explicitUrl + '/');
    });

    it('[MC10B] coreIdToUrl must fall back to derivation when no explicit URL is registered', async function () {
      await setupMultiCore(CORE_A);

      // CORE_B registered without a url field — coreIdToUrl must derive
      // from id + domain.
      await getPlatformDB().setCoreInfo(CORE_B, {
        id: CORE_B,
        url: null,
        ip: null,
        ipv6: null,
        cname: null,
        hosting: 'us-east-1',
        available: true
      });
      await platform._refreshCoreUrlCache();

      const url = platform.coreIdToUrl(CORE_B);
      assert.strictEqual(url, 'https://' + CORE_B + '.' + DOMAIN + '/');
    });

    it('[MC10C] wrong-core middleware must surface explicit URL in 421 response', async function () {
      await setupMultiCore(CORE_A);
      const explicitUrl = 'https://api3.example.com';
      await getPlatformDB().setCoreInfo(CORE_B, {
        id: CORE_B,
        url: explicitUrl,
        ip: null,
        ipv6: null,
        cname: null,
        hosting: 'us-east-1',
        available: true
      });
      await platform._refreshCoreUrlCache();

      const app = getApplication(true);
      await app.initiate();
      const request = await listeningAgent(app.expressApp);
      require('middleware/src/checkUserCore.ts')._resetPlatformCache();

      const username = 'mc10c-' + cuid.slug();
      await platform.setUserCore(username, CORE_B);

      const res = await request.get('/' + username + '/events');
      assert.strictEqual(res.status, 421);
      assert.strictEqual(res.body.error.coreUrl, explicitUrl + '/');

      require('middleware/src/checkUserCore.ts')._resetPlatformCache();
    });
  });
});
