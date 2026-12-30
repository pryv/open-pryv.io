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
 * [PDX] the data policy held in the platform store, over HTTP: a key read at
 * use changes what the core does at once (observed through the reader the
 * core uses, or the API), a key read when the workers start asks their
 * restart and is what the worker's start reads; the owner gate and the
 * second factor; the keys that stay in the files (the record of the
 * administrators' own acts, the proof of erasures, the private hosts webhook
 * calls may reach) cannot be written; the erasure ledger's retention applies
 * on a core only when it keeps the records at least as long as its files, and
 * a store write only lengthens it.
 */

const http = require('node:http');
const { withInjectedConfig, injectTestConfigSnapshot, listeningAgent } = require('test-helpers');
const { buildUploadLimits } = require('api-server/src/middleware/uploads.ts');
const { storageUsedIntervalMs } = require('api-server/src/methods/helpers/storageUsedJob.ts');
const registerTrackingFunctions = require('api-server/src/methods/trackingFunctions.ts').default;
const destination = require('business/src/webhooks/destination.ts');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');
const { readWebhookLimits } = require('api-server/src/methods/helpers/webhookLimits.ts');
const { autoDeletionConfig } = require('api-server/src/methods/helpers/autoDeletionPolicy.ts');
const { erasureLedgerConfig } = require('business/src/erasureLedger/config.ts');
const { managedRetentionConfig } = require('business/src/managedStorage/retention.ts');
const { readEventDeletionRetentionDays } = require('business/src/events/deletionRecordsPurge.ts');
const container = require('business/src/emails/container.ts');
const registrationPolicy = require('business/src/emails/registrationPolicy.ts');
const verificationCode = require('business/src/emails/verificationCode.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const BASE = '/system/admin/platform-config';
const PASSWORD = 'test-password-1';
const APP_ID = 'pryv-test-no-cors';

/** Whether the access-usage recorder is registered, as a worker's start registers it. */
async function trackingRegistered () {
  let registered = false;
  await registerTrackingFunctions({ register: () => { registered = true; } });
  return registered;
}

// Read when the workers start: a write asks their restart. Each with what the
// start of a worker reads (the JSON body parser: [PDX12]).
const AT_RESTART = {
  'uploads.maxSizeMb': [20, (config) => buildUploadLimits(config.get('uploads:maxSizeMb'), config.get('uploads:maxFiles')).maxSizeMb],
  'uploads.maxFiles': [5, (config) => buildUploadLimits(config.get('uploads:maxSizeMb'), config.get('uploads:maxFiles')).limits.files],
  'accessTracking.isActive': [false, () => trackingRegistered()],
  'account.storageUsed.intervalHours': [12, (config) => storageUsedIntervalMs(config) / 3600000],
  'account.autoDeletion.sweepIntervalMs': [3600000, (config) => autoDeletionConfig(config).sweepIntervalMs]
};

describe('[PDX] data policy in the platform store', function () {
  this.timeout(60000);
  let db, adminKey, coreId, config, fixtures;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.listUsers')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.api.has('auth.delete')) await require('api-server/src/methods/auth/delete.ts').default(app.api);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    fixtures = getNewFixture();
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
    config.replaceScopeConfig('platform-store', {});
    for (const id of roleUsers) await db.deletePlatformKv('admin-role/' + id);
    await fixtures.clean();
  });

  async function session (role, mfaAt = Date.now()) {
    const userId = uniqueName('pdx', 19);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, auth = adminKey) => coreRequest.put(BASE + '/' + key).set('authorization', auth).send({ value });
  const del = (key, auth = adminKey) => coreRequest.delete(BASE + '/' + key).set('authorization', auth);
  async function set (key, value) {
    const res = await put(key, value);
    assert.equal(res.status, 200, key + ': ' + JSON.stringify(res.body));
    assert.equal(res.body.entry.source, 'platform-db', key + ' applied here');
    return res.body;
  }
  async function user () {
    const username = uniqueName('pdx', 19);
    const fu = await fixtures.user(username, { password: PASSWORD });
    await fu.stream({ id: 's0', name: 'S0' });
    const login = await coreRequest.post('/' + username + '/auth/login').send({ username, password: PASSWORD, appId: APP_ID });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    return { username, token: login.body.token, userId: fu.attrs.id };
  }

  it('[PDX1] a key read when the workers start: written, the cores to restart are listed until their workers restart, and what a worker\'s start reads is the row', async () => {
    for (const [key, [value, atStart]] of Object.entries(AT_RESTART)) {
      await reset();
      assert.notDeepEqual(await atStart(config), value, key + ': the test value differs from the files\'');
      const written = await set(key, value);
      assert.equal(written.appliesAt, 'restart', key);
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.ok(list.body.restartPending.includes(coreId), key + ': ' + JSON.stringify(list.body.restartPending));
      // The restarted worker loads the store before it runs these.
      assert.deepEqual(await atStart(config), value, key + ' read at the start of a worker');
      await platformConfig.recordBoot(db, coreId, written.rev, false);
      assert.ok(!(await coreRequest.get(BASE).set('authorization', adminKey)).body.restartPending.includes(coreId), key);
    }
  });

  it('[PDX2] user-account.delete: who may delete an account, at once', async () => {
    const victim = await user();
    await set('user-account.delete', ['personalToken']);
    const refused = await coreRequest.delete('/users/' + victim.username).set('authorization', adminKey);
    assert.ok(refused.status === 403 || refused.status === 401, JSON.stringify(refused.body));
    await set('user-account.delete', ['adminToken']);
    const done = await coreRequest.delete('/users/' + victim.username).set('authorization', adminKey);
    assert.equal(done.status, 200, JSON.stringify(done.body));
  });

  it('[PDX3] auth.usernameChangeLimit: the changes an account may make, at once', async () => {
    const { username, token } = await user();
    const limit = async () => (await coreRequest.get('/' + username + '/account/username-changes').set('authorization', token)).body.usernameChangesLimit;
    const before = await limit();
    await set('auth.usernameChangeLimit', 0);
    assert.equal(await limit(), 0);
    const refused = await coreRequest.post('/' + username + '/account/change-username').set('authorization', token)
      .send({ newUsername: uniqueName('pdx', 19) });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    await del('auth.usernameChangeLimit');
    assert.equal(await limit(), before, 'the files\' value back');
  });

  it('[PDX4] account.maxEmails: an account may hold no more addresses, at once', async () => {
    const { username, token } = await user();
    await set('account.maxEmails', 1);
    assert.equal(await container.getMaxEmails(), 1);
    const add = await coreRequest.put('/' + username + '/account').set('authorization', token).send({ emails: { add: [cuid() + '@pdx.example.com', cuid() + '@pdx.example.com'] } });
    assert.ok(add.status >= 400, 'two more addresses than one: ' + JSON.stringify(add.body));
  });

  it('[PDX5] webhooks: the limits of a new webhook and the caps, at once', async () => {
    const { username, token } = await user();
    const app = await coreRequest.post('/' + username + '/accesses').set('authorization', token)
      .send({ name: 'pdx5', type: 'app', permissions: [{ streamId: 's0', level: 'read' }] });
    assert.equal(app.status, 201, JSON.stringify(app.body));
    const create = (n) => coreRequest.post('/' + username + '/webhooks').set('authorization', app.body.access.token).send({ url: 'https://hooks.example.com/pdx5-' + n });
    await set('webhooks.minIntervalMs', 7000);
    await set('webhooks.maxRetries', 3);
    await set('webhooks.maxPerAccess', 1);
    const first = await create(1);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.webhook.minIntervalMs, 7000);
    assert.equal(first.body.webhook.maxRetries, 3);
    const second = await create(2);
    assert.equal(second.status, 400, JSON.stringify(second.body));
    assert.match(second.body.error.message, /Webhook limit/);
    await set('webhooks.maxPerUser', 7);
    await set('webhooks.maxScopes', 3);
    assert.deepEqual(readWebhookLimits((k) => config.get(k)), { maxPerAccess: 1, maxPerUser: 7, maxScopes: 3 });
  });

  it('[PDX5B] webhooks.requestTimeoutMs: the next call the core makes gives up after the row\'s time', async function () {
    this.timeout(30000);
    // A receiver that accepts the call and never answers. Reaching it on the
    // loopback is allowed by the files (allowedPrivateHosts stays there).
    const sockets = new Set();
    const receiver = http.createServer(() => {});
    receiver.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + receiver.address().port + '/pdx5b';
    const restore = injectTestConfigSnapshot({ webhooks: { allowedPrivateHosts: ['127.0.0.1'] } });
    try {
      assert.equal(destination.currentSettings().timeoutMs, config.getLocal('webhooks:requestTimeoutMs'), 'the files\' value first');
      await set('webhooks.requestTimeoutMs', 1000);
      const t0 = Date.now();
      await assert.rejects(destination.postWebhook(url, { pdx: 1 }), (err) => err instanceof destination.WebhookCallError && err.kind === 'timeout');
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 900 && elapsed < 5000, 'gave up after the row\'s time: ' + elapsed + ' ms');
      assert.ok(config.get('webhooks').runsSize != null, 'the other settings of the files stay');
    } finally {
      restore();
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => receiver.close(resolve));
    }
  });

  it('[PDX6] the account policy, the erasure and the managed data: read at use, at once', async () => {
    const LIVE = [
      ['updates.ignoreProtectedFields', true, () => config.get('updates').ignoreProtectedFields],
      ['account.emailVerification.tokenMaxAgeMs', 3600000, () => container.getVerificationTokenMaxAgeMs()],
      ['account.emailVerification.resendCooldownMs', 30000, () => container.getResendCooldownMs()],
      ['account.emailVerification.codeMaxAttempts', 3, () => verificationCode.getCodeMaxAttempts()],
      ['account.emailVerification.codeFailuresPerDay', 4, () => verificationCode.getCodeFailuresPerDay()],
      ['account.emailVerification.registrationCodeMaxAgeMs', 120000, () => registrationPolicy.getRegistrationCodeMaxAgeMs()],
      ['account.emailVerification.registrationCodeMaxAttempts', 2, () => registrationPolicy.getRegistrationCodeMaxAttempts()],
      ['account.emailVerification.registrationCodeResendCooldownMs', 30000, () => registrationPolicy.getRegistrationCodeResendCooldownMs()],
      ['account.emailVerification.registrationCodeDailyLimit', 3, () => registrationPolicy.getRegistrationCodeDailyLimit()],
      ['account.emailVerification.registrationCodeFailuresPerDay', 6, () => registrationPolicy.getRegistrationCodeFailuresPerDay()],
      ['account.emailVerification.registrationProofMaxAgeMs', 300000, () => registrationPolicy.getRegistrationProofMaxAgeMs()],
      // mailBudgets reads the key through the boiler configuration at each count.
      ['account.emailVerification.registrationCodesPerIpPerHour', 2, () => require('@pryv/boiler').getConfigUnsafe().get('account:emailVerification:registrationCodesPerIpPerHour')],
      ['account.emailVerification.addressesPerAccountPerDay', 2, () => require('@pryv/boiler').getConfigUnsafe().get('account:emailVerification:addressesPerAccountPerDay')],
      ['accountErasure.ledger.retentionDays', 4000, () => erasureLedgerConfig(config).retentionDays],
      ['managedStorage.onUserDelete', 'erase', () => managedRetentionConfig(config).onUserDelete],
      ['managedStorage.retentionDays', 30, () => managedRetentionConfig(config).retentionDays],
      // The sweep reads the whole block at each pass: a row merges into it.
      ['account.autoDeletion.enabled', false, () => autoDeletionConfig(config).enabled],
      ['account.autoDeletion.dryRun', true, () => autoDeletionConfig(config).dryRun],
      ['account.autoDeletion.inactivity.minDays', 30, () => autoDeletionConfig(config).inactivity.minDays],
      ['account.autoDeletion.inactivity.maxDays', 3000, () => autoDeletionConfig(config).inactivity.maxDays],
      ['account.autoDeletion.inactivity.defaultDays', 365, () => autoDeletionConfig(config).inactivity.defaultDays],
      ['account.autoDeletion.inactivity.countAppUse', true, () => autoDeletionConfig(config).inactivity.countAppUse],
      ['account.autoDeletion.userOverride', false, () => autoDeletionConfig(config).userOverride],
      ['account.autoDeletion.allowUserOptOut', false, () => autoDeletionConfig(config).allowUserOptOut],
      ['account.autoDeletion.reminders.minNoticeDays', 10, () => autoDeletionConfig(config).reminders.minNoticeDays],
      ['account.autoDeletion.date.minLeadDays', 30, () => autoDeletionConfig(config).date.minLeadDays],
      ['account.autoDeletion.reminders.leadDays', [30, 10], () => autoDeletionConfig(config).reminders.leadDays],
      ['account.autoDeletion.maxDeletionsPerPass', 5, () => autoDeletionConfig(config).maxDeletionsPerPass],
      ['account.autoDeletion.transfer.claimWindowDays', 60, () => autoDeletionConfig(config).transfer.claimWindowDays]
    ];
    for (const [key, value, read] of LIVE) {
      assert.notDeepEqual(await read(), value, key + ': the test value differs from the files\'');
      const written = await set(key, value);
      assert.equal(written.appliesAt, 'live', key);
      assert.deepEqual(await read(), value, key);
    }
    const list = await coreRequest.get(BASE).set('authorization', adminKey);
    assert.ok(!list.body.restartPending.includes(coreId), 'no restart asked');
    // The other settings of a block stay the files'.
    assert.equal(autoDeletionConfig(config).sweepIntervalMs, autoDeletionConfig({ get: (p) => config.getLocal(p) }).sweepIntervalMs);
  });

  it('[PDX7] account.emailVerification.requireAtRegistration: the registration gate, at once; refused where mail cannot be sent', async () => {
    const info = async () => (await coreRequest.get('/reg/service/info')).body.features.emailVerification.atRegistration;
    // A core whose mail is off refuses the gate.
    await withInjectedConfig({ services: { email: { enabled: false } } }, async () => {
      const refused = await put('account.emailVerification.requireAtRegistration', true);
      assert.equal(refused.status, 400, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'platform-config-cross-check');
    });
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
    const before = await info();
    const res = await put('account.emailVerification.requireAtRegistration', !before);
    if (!before && res.status === 400) {
      // This core cannot send mail: the gate would block every registration.
      assert.equal(res.body.error.id, 'platform-config-cross-check', JSON.stringify(res.body));
      assert.equal(await info(), false);
      return;
    }
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(await info(), !before);
    assert.equal(await registrationPolicy.isRegistrationVerificationRequired(), !before);
  });

  it('[PDX8] the erasure ledger\'s retention: a shorter row is not applied on this core, a longer one is', async () => {
    const own = erasureLedgerConfig(config).retentionDays;
    assert.ok(own > 30, 'this core keeps the records ' + own + ' days');
    const shorter = await put('accountErasure.ledger.retentionDays', 30);
    assert.equal(shorter.status, 200, JSON.stringify(shorter.body));
    assert.notEqual(shorter.body.entry.source, 'platform-db', 'not applied here');
    assert.equal(erasureLedgerConfig(config).retentionDays, own);
    const list = await coreRequest.get(BASE).set('authorization', adminKey);
    const row = list.body.entries.find((e) => e.key === 'accountErasure.ledger.retentionDays');
    assert.equal(row.source, 'local');
    assert.equal(row.value, 30);
    assert.match(JSON.stringify(row.notApplied), /at least as long/);
    await set('accountErasure.ledger.retentionDays', 0);
    assert.equal(erasureLedgerConfig(config).retentionDays, 0, 'kept forever');
  });

  it('[PDX8B] the event deletion records\' retention: a row only keeps them at least as long as the files; the purge reads the row in force', async () => {
    const key = 'versioning.deletionRecords.retentionDays';
    const days = () => readEventDeletionRetentionDays(config);
    // The files keep them forever (the shipped 0): a row may hold 0 only.
    assert.equal(days(), null);
    const on = await put(key, 30);
    assert.equal(on.status, 409, JSON.stringify(on.body));
    assert.equal(on.body.error.id, 'platform-config-lengthen-only');
    assert.match(on.body.error.message, /forever/);
    await set(key, 0);
    assert.equal(days(), null);
    assert.deepEqual((await platformConfig.listEntries(db)).map((e) => e.key), [key]);
    await reset();
    // The files keep them 30 days: a row may lengthen it or turn the purge off.
    await withInjectedConfig({ versioning: { deletionRecords: { retentionDays: 30 } } }, async () => {
      assert.equal(days(), 30);
      const shorter = await put(key, 10);
      assert.equal(shorter.status, 409, JSON.stringify(shorter.body));
      assert.equal(shorter.body.error.id, 'platform-config-lengthen-only');
      assert.equal(shorter.body.error.data.local, 30);
      await set(key, 60);
      assert.equal(days(), 60, 'the purge reads the row in force');
      await set(key, 0);
      assert.equal(days(), null, 'a row of 0 turns the purge off');
      // A shorter row put straight into the store (or written through a core with other files) is not loaded here.
      await db.setPlatformKv(platformConfig.ROW_PREFIX + key, JSON.stringify({ value: 10, updatedAt: Date.now(), updatedBy: { kind: 'cli', coreId } }));
      await platformConfig.loadScope(config, db, coreId);
      assert.equal(days(), 30, 'the files\' value stays');
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      const row = list.body.entries.find((e) => e.key === key);
      assert.equal(row.source, 'local');
      assert.match(JSON.stringify(row.notApplied), /at least as long/);
    });
  });

  it('[PDX8C] bin/platform-config.js set of the event deletion records\' retention: shorter than the core\'s files refused, written with --force', async function () {
    this.timeout(120000);
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const cli = (env, ...args) => {
      const res = spawnSync('node', [path.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv(), ...env }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const key = 'versioning.deletionRecords.retentionDays';
    const value = async () => (await platformConfig.getEntry(db, key))?.value;
    // The files keep them forever (the shipped 0): turning the purge on is refused.
    const on = cli({}, 'set', key, '30');
    assert.equal(on.status, 1, on.stdout + on.stderr);
    assert.match(on.stderr, /forever/);
    assert.match(on.stderr, /--force writes it anyway/);
    assert.equal(await value(), undefined, 'nothing written');
    const forced = cli({}, 'set', key, '30', '--force');
    assert.equal(forced.status, 0, forced.stdout + forced.stderr);
    assert.match(forced.stdout, /--force/);
    assert.equal(await value(), 30, 'written with --force');
    await reset();
    // The files of the core running it keep them 30 days: a shorter row refused, a longer one written.
    const files = { versioning__deletionRecords__retentionDays: '30' };
    const shorter = cli(files, 'set', key, '10');
    assert.equal(shorter.status, 1, shorter.stdout + shorter.stderr);
    assert.match(shorter.stderr, /30 days/);
    assert.equal(await value(), undefined, 'nothing written');
    const longer = cli(files, 'set', key, '60');
    assert.equal(longer.status, 0, longer.stdout + longer.stderr);
    assert.equal(await value(), 60);
    const off = cli(files, 'set', key, '0');
    assert.equal(off.status, 0, off.stdout + off.stderr);
    assert.equal(await value(), 0, 'a row of 0 turns the purge off');
    const forcedShorter = cli(files, 'set', key, '10', '--force');
    assert.equal(forcedShorter.status, 0, forcedShorter.stdout + forcedShorter.stderr);
    assert.equal(await value(), 10);
  });

  it('[PDX9] what records the administrators\' own acts or proves erasures, and the private hosts webhook calls may reach, cannot be written', async () => {
    const VALUES = { 'webhooks.allowedPrivateHosts': ['10.0.0.0/8'] };
    for (const key of ['audit.platformTrail.retentionDays', 'audit.platformTrail.pruneOnlyExported', 'audit.accountTrails.retentionDays', 'audit.active', 'audit.onUserDelete',
      'accountErasure.ledger.enabled', 'integrity.algorithm', 'webhooks.allowedPrivateHosts']) {
      const res = await put(key, VALUES[key] ?? (key.endsWith('Days') ? 30 : false));
      assert.equal(res.status, 404, key + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'unknown-resource', key);
    }
    // An integrity check is turned off by a file line only: a row holds `true` (it reaches the processes through the boot cache).
    const off = await put('integrity.isActive.events', false);
    assert.equal(off.status, 400, JSON.stringify(off.body));
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
  });

  it('[PDX9B] a row of the private hosts put straight into the store is not loaded: a private receiver stays refused', async () => {
    const files = config.get('webhooks:allowedPrivateHosts');
    await db.setPlatformKv(platformConfig.ROW_PREFIX + 'webhooks.allowedPrivateHosts',
      JSON.stringify({ value: ['10.0.0.0/8', '169.254.169.254'], updatedAt: Date.now(), updatedBy: { kind: 'cli', coreId } }));
    await platformConfig.loadScope(config, db, coreId);
    assert.deepEqual(config.get('webhooks:allowedPrivateHosts'), files, 'the files\' value stays');
    assert.match(destination.webhookUrlProblem('http://10.1.2.3/hook') ?? '', /private/);
    assert.match(destination.webhookUrlProblem('http://169.254.169.254/latest') ?? '', /private|link-local/);
  });

  it('[PDX10] the owner gate and the second factor: what a deletion keeps, who may delete, the auto-deletion, the managed data, the limits of the unauthenticated mail paths', async () => {
    const OWNER = {
      'versioning.deletionMode': 'keep-everything',
      'user-account.delete': ['adminToken'],
      'auth.usernameChangeLimit': 1,
      'accountErasure.ledger.retentionDays': 0,
      'accessTracking.isActive': true,
      'account.autoDeletion.dryRun': true,
      'managedStorage.retentionDays': 30
    };
    const operator = await session('operator');
    for (const [key, value] of Object.entries(OWNER)) {
      const refused = await put(key, value, operator);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
    }
    const tracking = await put('accessTracking.isActive', true, operator);
    assert.equal(tracking.body.error.data?.permission, 'config:security', 'access tracking is owner only: ' + JSON.stringify(tracking.body));
    // Not owner-only: the operator, with a recent second factor where asked.
    assert.equal((await put('webhooks.maxRetries', 4, operator)).status, 200);
    const stale = await session('operator', Date.now() - 60 * MIN);
    // The limits of the unauthenticated mail paths: a recent second factor.
    const LIMITS = {
      'account.emailVerification.registrationCodesPerIpPerHour': 5,
      'account.emailVerification.addressesPerAccountPerDay': 5,
      'account.emailVerification.resendCooldownMs': 30000,
      'account.emailVerification.registrationCodeResendCooldownMs': 30000
    };
    for (const [key, value] of Object.entries(LIMITS)) {
      const refused = await put(key, value, stale);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.stepUp, true, key);
      assert.equal((await put(key, value, operator)).status, 200, key);
      // A row cannot turn them off.
      const off = await put(key, 0, operator);
      assert.equal(off.status, 400, key + ': ' + JSON.stringify(off.body));
    }
    // The owner without a recent second factor is refused too.
    const staleOwner = await session('owner', Date.now() - 60 * MIN);
    for (const key of ['accessTracking.isActive', 'versioning.deletionMode']) {
      const refused = await put(key, OWNER[key], staleOwner);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data?.stepUp, true, key);
    }
    const owner = await session('owner');
    for (const [key, value] of Object.entries(OWNER).filter(([k]) => !k.startsWith('managedStorage.'))) {
      assert.equal((await put(key, value, owner)).status, 200, key);
    }
    // The managed data keys also need `managedStorage:write`, which the owner
    // holds only where the managed store is mounted (the capability offered).
    const managed = await put('managedStorage.retentionDays', 30, owner);
    if (config.get('managedStorage:active') === true) {
      assert.equal(managed.status, 200, JSON.stringify(managed.body));
    } else {
      assert.equal(managed.status, 403, JSON.stringify(managed.body));
      assert.equal(managed.body.error.data?.permission, 'managedStorage:write', JSON.stringify(managed.body));
    }
  });

  it('[PDX11] versioning: what an update and a deletion keep follows the row at the next change, in a worker whose stores were built before it', async () => {
    // The stores of this core were built before the row (as an API worker's,
    // built before it loads the store's values).
    const mall = await require('mall').getMall();
    const { username, token, userId } = await user();
    const path = '/' + username + '/events';
    const create = async () => {
      const res = await coreRequest.post(path).set('authorization', token).send({ streamIds: ['s0'], type: 'note/txt', content: 'first' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const id = res.body.event.id;
      const updated = await coreRequest.put(path + '/' + id).set('authorization', token).send({ content: 'second' });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      return id;
    };
    const remove = async (id) => {
      for (let i = 0; i < 2; i++) assert.equal((await coreRequest.delete(path + '/' + id).set('authorization', token)).status, 200);
    };
    const history = (id) => mall.events.getHistory(userId, id);

    const files = await create();
    assert.equal((await history(files)).length, 0, 'the files keep no history');

    await set('versioning.forceKeepHistory', true);
    const kept = await create();
    assert.deepEqual((await history(kept)).map((v) => v.content), ['first'], 'the update kept the previous version');
    // The files' deletion mode (keep-nothing): the deletion removes the history.
    await remove(kept);
    assert.equal((await history(kept)).length, 0, 'keep-nothing');

    await set('versioning.deletionMode', 'keep-everything');
    const everything = await create();
    await remove(everything);
    const versions = await history(everything);
    // The versions before the update, the trashing and the deletion: all kept, content included.
    assert.ok(versions.length >= 2, JSON.stringify(versions));
    assert.ok(versions.some((v) => v.content === 'first'), JSON.stringify(versions));
    assert.ok(versions.some((v) => v.content === 'second'), JSON.stringify(versions));

    // Back to the files' values: the next change follows them.
    await reset();
    const back = await create();
    assert.equal((await history(back)).length, 0, 'the files\' value back');
  });

  it('[PDX12] uploads.maxSizeMb: the JSON body parser, built at the first request, bounds JSON bodies by the row', async () => {
    // Built before the row, as an API worker builds its app before it loads
    // the store's values; the first request comes after.
    const { expressAppInit } = require('api-server/src/expressApp.ts');
    const front = await expressAppInit(globalThis.app.logging);
    front.post('/pdx12', (req, res) => res.json({ length: JSON.stringify(req.body).length }));
    await set('uploads.maxSizeMb', 1);
    const request = await listeningAgent(front);
    const body = (bytes) => ({ text: 'x'.repeat(bytes) });
    const big = await request.post('/pdx12').set('content-type', 'application/json').send(body(2 * 1024 * 1024));
    assert.equal(big.status, 413, 'a 2 MB JSON body over the row\'s 1 MB');
    const small = await request.post('/pdx12').set('content-type', 'application/json').send(body(512 * 1024));
    assert.equal(small.status, 200, JSON.stringify(small.body).slice(0, 200));
    assert.ok(small.body.length > 512 * 1024);
  });

  it('[PDX13] the erasure ledger\'s retention only lengthens through the store: lower, 0 to days and delete refused (409), raise accepted', async () => {
    const key = 'accountErasure.ledger.retentionDays';
    const owner = await session('owner');
    const lengthenOnly = (res, label) => {
      assert.equal(res.status, 409, label + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'platform-config-lengthen-only', label);
      assert.match(res.body.error.message, /only be lengthened/, label);
      assert.equal(res.body.error.data.key, key, label);
    };
    assert.equal((await put(key, 3650, owner)).status, 200, 'no row: written');
    const lower = await put(key, 2000, owner);
    lengthenOnly(lower, 'lower');
    assert.equal(lower.body.error.data.current, 3650);
    lengthenOnly(await coreRequest.put(BASE + '/' + key).set('authorization', owner).send({ value: 2000, validateOnly: true }), 'dry run of a lower value');
    lengthenOnly(await del(key, owner), 'delete');
    assert.equal((await put(key, 4000, owner)).status, 200, 'raise');
    assert.equal((await put(key, 0, owner)).status, 200, 'forever');
    lengthenOnly(await put(key, 36500, owner), '0 to a number of days');
    lengthenOnly(await del(key, adminKey), 'delete, admin key too');
    // No HTTP parameter lifts it (the command-line flag's name, or the write option's).
    for (const extra of ['shortenLedgerRetention', 'shorten-ledger-retention', 'allowShortening']) {
      const body = await coreRequest.put(BASE + '/' + key).set('authorization', adminKey).send({ value: 30, [extra]: true });
      assert.equal(body.status, 400, extra + ': ' + JSON.stringify(body.body));
      // The DELETE route reads `ifRev` alone from its query: the rest is not passed on, and the refusal stands.
      lengthenOnly(await coreRequest.delete(BASE + '/' + key).set('authorization', adminKey).query({ [extra]: 'true' }), 'delete with ?' + extra);
    }
    const rows = await platformConfig.listEntries(db);
    assert.deepEqual(rows.map((e) => [e.key, e.value]), [[key, 0]], 'the row in force stays');
    // A seed (take-over) never replaces the row in force.
    const seeded = await coreRequest.post(BASE + '/seed').set('authorization', owner).send({ keys: [key] });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    assert.deepEqual(seeded.body.written, []);
    assert.deepEqual((await platformConfig.getEntry(db, key)).value, 0);
  });

  it('[PDX14] bin/platform-config.js --shorten-ledger-retention lowers and removes the ledger retention\'s row, recorded in the platform trail; nothing else lifts the refusal', async function () {
    this.timeout(120000);
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const cli = (...args) => {
      const res = spawnSync('node', [path.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const key = 'accountErasure.ledger.retentionDays';
    const value = async () => (await platformConfig.getEntry(db, key))?.value;
    const since = Date.now() / 1000 - 1;
    assert.equal((await put(key, 3650)).status, 200);

    // Without the flag, --force or not: refused, nothing written.
    for (const args of [['set', key, '2000'], ['set', key, '2000', '--force'], ['unset', key]]) {
      const res = cli(...args);
      assert.equal(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /only lengthen/, args.join(' '));
      assert.match(res.stderr, /--force does not lift it/, args.join(' '));
    }
    assert.equal(await value(), 3650);
    // The flag on another key, or another command: refused before anything is done.
    for (const args of [['set', 'webhooks.maxRetries', '3', '--shorten-ledger-retention'], ['unset', 'webhooks.maxRetries', '--shorten-ledger-retention'],
      ['seed', '--shorten-ledger-retention'], ['import', 'x.json', '--shorten-ledger-retention']]) {
      const res = cli(...args);
      assert.equal(res.status, 2, args.join(' ') + ': ' + res.stderr);
      assert.match(res.stderr, /--shorten-ledger-retention goes with set or unset of accountErasure\.ledger\.retentionDays only/);
    }
    assert.deepEqual((await platformConfig.listEntries(db)).map((e) => e.key), [key], 'nothing else written');

    // With the flag: lowered, then removed.
    const lowered = cli('set', key, '2000', '--shorten-ledger-retention');
    assert.equal(lowered.status, 0, lowered.stdout + lowered.stderr);
    assert.equal(await value(), 2000);
    const removed = cli('unset', key, '--shorten-ledger-retention');
    assert.equal(removed.status, 0, removed.stdout + removed.stderr);
    assert.equal(await value(), undefined);
    // The history records both writes, by the command line.
    const history = (await platformConfig.listHistory(db)).filter((h) => h.changes.some((c) => c.key === key)).slice(0, 2);
    assert.deepEqual(history.map((h) => h.updatedBy.kind), ['cli', 'cli']);

    // The platform-trail records, flagged as a shortening.
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.platformConfig.ledgerRetentionShortened'] }]] }] }))
      .filter((e) => e.time >= since)
      .map((e) => e.content.record)
      .sort((a, b) => (a.diff.after === null ? 1 : 0) - (b.diff.after === null ? 1 : 0));
    assert.equal(records.length, 2, JSON.stringify(records));
    for (const r of records) {
      assert.equal(r.shortening, true);
      assert.equal(r.target.key, key);
      assert.equal(r.subject.via, 'cli');
    }
    assert.deepEqual(records.map((r) => r.diff), [{ before: 3650, after: 2000 }, { before: 2000, after: null }]);
  });

  it('[BQPC1] bin/platform-config.js import and revert check the ledger retention\'s lengthen-only rule before their first write', async function () {
    this.timeout(120000);
    const path = require('node:path');
    const fs = require('node:fs');
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { childStorageEngineEnv } = require('test-helpers');
    const root = path.resolve(require.resolve('api-server/package.json'), '../../../');
    const cli = (...args) => {
      const res = spawnSync('node', [path.join(root, 'bin/platform-config.js'), ...args], {
        cwd: root, env: { ...process.env, ...childStorageEngineEnv() }, encoding: 'utf8', timeout: 60000
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
    };
    const key = 'accountErasure.ledger.retentionDays';
    const value = async (k) => (await platformConfig.getEntry(db, k))?.value;
    const refusedRevert = async (label) => {
      const [h] = (await platformConfig.listHistory(db)).filter((e) => e.changes.some((c) => c.key === key));
      const res = cli('revert', String(h.rev));
      assert.equal(res.status, 1, label + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /nothing reverted/, label);
      assert.match(res.stderr, /would shorten the retention/, label);
      assert.match(res.stderr, /--shorten-ledger-retention does/, label);
    };
    assert.equal((await put(key, 3650)).status, 200);
    // Reverting the creation of the row removes it: a shortening.
    await refusedRevert('revert of the creation');
    assert.equal(await value(key), 3650);
    assert.equal((await put(key, 4000)).status, 200);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bqpc1-'));
    try {
      // A key before the shortening one in the file: nothing is written (--force lifts the boot checks only).
      const file = path.join(tmp, 'import.json');
      fs.writeFileSync(file, JSON.stringify({ entries: { 'webhooks.maxRetries': 3, [key]: 2000 } }));
      const imported = cli('import', file, '--force');
      assert.equal(imported.status, 1, imported.stdout + imported.stderr);
      assert.match(imported.stderr, /nothing imported/);
      assert.match(imported.stderr, /would shorten the retention/);
      assert.match(imported.stderr, /--shorten-ledger-retention does/);
      assert.equal(await value('webhooks.maxRetries'), undefined, 'the key before it not written');
      assert.equal(await value(key), 4000);

      // Reverting the raise (back to 3650) shortens too.
      await refusedRevert('revert of the raise');
      assert.equal(await value(key), 4000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
