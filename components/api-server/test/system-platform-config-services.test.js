/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCSX] the services settings held in the platform store, over HTTP: every
 * key is written and applied on this core (a key read when the workers start
 * asks their restart, and is what their start reads); shared secrets follow
 * the rows at once; the owner gate and the second factor; the keys that stay
 * in the files cannot be written; the files are a floor for Let's Encrypt.
 */

const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const platformConfig = require('business/src/platformConfig/index.ts');
const { memberAccessOptionsFromConfig } = require('cmc/src/handleMemberAccess.ts');
const { injectTestConfigSnapshot, uniqueName } = require('test-helpers');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const BASE = '/system/admin/platform-config';

// A value of each key this core applies (none adds a problem to its files).
const SAMPLES = {
  'services.email.enabled': true,
  'services.email.sendWelcome': true,
  'services.email.sendResetPassword': true,
  'services.email.sendVerifyEmail': true,
  'services.email.sendMfaChange': false,
  'services.email.sendExternalIdReleased': false,
  'services.email.sendAccountDeletionScheduled': true,
  'services.email.sendAccountDeletionReminder': true,
  'services.email.sendAccountDeletionBlocked': true,
  'services.email.sendAccountSuspended': true,
  'services.email.sendAccountTransferNamed': true,
  'services.email.sendAccountTransferClaim': true,
  'services.email.sendAccountTransferStarted': true,
  'services.email.sendAccountTransferCancelled': true,
  'services.email.sendAccountTransferLapsed': true,
  'services.email.sendAccountTransferCompleted': true,
  'services.email.sendOauthReviewDecision': false,
  'services.email.maxPerHour': 250,
  'services.email.welcomeTemplate': 'welcome-email',
  'services.email.resetPasswordTemplate': 'reset-password',
  'services.email.verifyEmailTemplate': 'verify-email',
  'services.email.emailChallengeTemplate': 'email-challenge',
  'services.email.mfaChangeTemplate': 'mfa-change-2',
  'services.email.externalIdReleasedTemplate': 'external-id-released',
  'services.email.accountDeletionScheduledTemplate': 'account-deletion-scheduled',
  'services.email.accountDeletionReminderTemplate': 'account-deletion-reminder',
  'services.email.accountDeletionBlockedTemplate': 'account-deletion-blocked',
  'services.email.accountSuspendedTemplate': 'account-suspended',
  'services.email.accountTransferNamedTemplate': 'account-transfer-named',
  'services.email.accountTransferClaimTemplate': 'account-transfer-claim',
  'services.email.accountTransferStartedTemplate': 'account-transfer-started',
  'services.email.accountTransferCancelledTemplate': 'account-transfer-cancelled',
  'services.email.accountTransferLapsedTemplate': 'account-transfer-lapsed',
  'services.email.accountTransferCompletedTemplate': 'account-transfer-completed',
  'services.email.oauthReviewDecisionTemplate': 'oauth-review-decision',
  'services.email.templateLinkHosts': ['cdn.example.com'],
  'services.email.from.name': 'Pryv Lab',
  'services.email.from.address': 'noreply@example.com',
  // `true` applies only where the files hold letsEncrypt.atRestKey ([PSV6]).
  'letsEncrypt.enabled': false,
  'letsEncrypt.email': 'ops@example.com',
  'letsEncrypt.renewBeforeDays': 20,
  'letsEncrypt.staging': true,
  'oauth.accessTokenTTL': 900,
  'oauth.refreshTokenTTL': 86400,
  'oauth.refreshReuseGraceSeconds': 5,
  'oauth.refreshRetireGraceSeconds': 30,
  'oauth.idTokenTTL': 600,
  'oauth.developerTerms': { url: 'https://example.com/terms', version: '2026-12' },
  'oauth.clientRegistration.limits.appsPerAccount': 3,
  'oauth.clientRegistration.limits.creationsPerDay': 2,
  'oauth.clientRegistration.audiences': ['https://api.example.com/'],
  'oauth.clientMetadataDocuments.mode': 'off',
  'oauth.clientMetadataDocuments.allowedHosts': ['apps.example.com'],
  'oauth.clientMetadataDocuments.deniedHosts': ['bad.example.com'],
  'oauth.clientMetadataDocuments.cacheSeconds': 120,
  'oauth.clientMetadataDocuments.staleGraceSeconds': 60,
  'oauth.clientMetadataDocuments.negativeCacheSeconds': 30,
  'oauth.clientMetadataDocuments.fetchTimeoutMs': 2000,
  'oauth.clientMetadataDocuments.maxDocumentBytes': 4096,
  'oauth.clientMetadataDocuments.fetchesPerMinute': 30,
  'oauth.clientMetadataDocuments.newClientsPerMinute': 5,
  'oauth.clientMetadataDocuments.unconsentedRowSeconds': 900,
  'oauth.clientMetadataDocuments.authMethods': ['private_key_jwt'],
  'oauth.clientMetadataDocuments.client.launchTypes': ['web'],
  'oauth.clientMetadataDocuments.client.subjectType': 'public',
  'oauth.clientMetadataDocuments.client.maxEntries': 10,
  'oauth.clientMetadataDocuments.client.offlineAccessAllowed': false,
  'oauth.clientMetadataDocuments.client.accessTokenTTL': 300,
  'oauth.clientMetadataDocuments.client.refreshTokenTTL': 7200,
  'oauth.clientMetadataDocuments.client.refreshTokenAbsoluteTTL': 86400,
  'oauth.clientMetadataDocuments.client.regions': ['eu'],
  'cmc.trustedPeers': [{ host: 'health.example.org', api: 'https://api.example.org/pryv/{username}/' }],
  'cmc.allowedPeerHosts': ['partner.example'],
  'cmc.memberAccess.ratePerMinute': 10,
  'cmc.memberAccess.mintBurst': 20,
  'cmc.memberAccess.askRatePerMinute': 30,
  'cmc.memberAccess.askBurst': 40,
  'cmc.memberAccess.chatRatePerMinute': 5,
  'cmc.memberAccess.chatBurst': 6,
  'cmc.memberAccess.defaultTtl': 7200,
  'cmc.memberAccess.minTtl': 120,
  'cmc.memberAccess.maxTtl': 86400,
  'cmc.memberAccess.allowNameOnly': false,
  'delegation.maxPendingInvitesReceived': 7,
  'delegation.maxPendingInvitesSent': 3,
  'delegation.accountCreation.followRegistrationPolicy': true,
  'delegation.accountCreation.maxPerDay': 2,
  'sharedSecrets.enabled': true,
  'sharedSecrets.maxSizeBytes': 1024,
  'sharedSecrets.maxTtl': 3600,
  'setup.codeTtlHours': 48,
  'setup.registrationWhilePending': 'closed'
};
const FAMILIES = /^(services\.email|letsEncrypt|sharedSecrets|delegation|cmc|setup)\.|^oauth\.(accessTokenTTL|refreshTokenTTL|refreshReuseGraceSeconds|refreshRetireGraceSeconds|idTokenTTL|developerTerms|clientRegistration\.limits\.|clientRegistration\.audiences|clientMetadataDocuments\.)/;

// Read when the workers start: what their start reads.
const AT_RESTART = {
  'services.email.from.name': (config) => config.get('services:email').from.name,
  'services.email.from.address': (config) => config.get('services:email').from.address,
  'cmc.memberAccess.defaultTtl': (config) => memberAccessOptionsFromConfig(config).defaultTtl,
  'cmc.memberAccess.minTtl': (config) => memberAccessOptionsFromConfig(config).minTtl,
  'cmc.memberAccess.maxTtl': (config) => memberAccessOptionsFromConfig(config).maxTtl,
  'cmc.memberAccess.allowNameOnly': (config) => memberAccessOptionsFromConfig(config).allowNameOnly
};

describe('[PCSX] services settings in the platform store', function () {
  this.timeout(60000);
  let db, adminKey, coreId, config, fixtures;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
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
    const userId = uniqueName('pcsx', 20);
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN });
    return 'AdminSession ' + token;
  }
  const put = (key, value, auth = adminKey) => coreRequest.put(BASE + '/' + key).set('authorization', auth).send({ value });
  const del = (key, auth = adminKey) => coreRequest.delete(BASE + '/' + key).set('authorization', auth);

  it('[PCSX1] every key: written and applied on this core at once, or listed for a restart of the workers whose start then reads the row', async () => {
    const keys = Object.keys(platformConfig.SCHEMA).filter((k) => FAMILIES.test(k)).sort();
    assert.deepEqual(Object.keys(SAMPLES).sort(), keys, 'a sample for every key');
    for (const key of keys) {
      const res = await put(key, SAMPLES[key]);
      assert.equal(res.status, 200, key + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'platform-db', key + ' applied here: ' + JSON.stringify(res.body.entry));
      assert.deepEqual(config.get(platformConfig.configPath(key)), SAMPLES[key], key + ' read by this core');
      assert.equal(res.body.appliesAt, platformConfig.SCHEMA[key].appliesAt, key);
    }
    for (const [key, atStart] of Object.entries(AT_RESTART)) {
      await reset();
      assert.notDeepEqual(atStart(config), SAMPLES[key], key + ': the sample differs from the files\'');
      const written = (await put(key, SAMPLES[key])).body;
      const list = await coreRequest.get(BASE).set('authorization', adminKey);
      assert.ok(list.body.restartPending.includes(coreId), key + ': ' + JSON.stringify(list.body.restartPending));
      assert.deepEqual(atStart(config), SAMPLES[key], key + ' read at the start of a worker');
      await platformConfig.recordBoot(db, coreId, written.rev, false);
      assert.ok(!(await coreRequest.get(BASE).set('authorization', adminKey)).body.restartPending.includes(coreId), key);
    }
  });

  it('[PCSX2] shared secrets follow the rows at once: off, the longest lifetime, the largest secret; the files\' values back when the rows go', async () => {
    const username = cuid();
    const token = cuid();
    const path = '/' + username + '/shared-secrets';
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const create = (over = {}) => coreRequest.post(path).set('Authorization', token)
      .send(Object.assign({ ttl: 300, title: 'pcsx', onConsumed: { message: 'used' }, secret: { token: 'abc' } }, over));
    assert.equal((await create()).status, 201);

    assert.equal((await put('sharedSecrets.enabled', false)).status, 200);
    assert.notEqual((await create()).status, 201, 'refused while the row turns them off');
    assert.equal((await del('sharedSecrets.enabled')).status, 200);
    assert.equal((await create()).status, 201, 'the files\' value back');

    assert.equal((await put('sharedSecrets.maxTtl', 60)).status, 200);
    assert.equal((await create({ ttl: 300 })).status, 400, 'longer than the row allows');
    assert.equal((await create({ ttl: 60 })).status, 201);

    assert.equal((await put('sharedSecrets.maxSizeBytes', 256)).status, 200);
    assert.equal((await create({ ttl: 60, secret: { blob: 'x'.repeat(400) } })).status, 400, 'larger than the row allows');
    await reset();
    assert.equal((await create({ ttl: 300, secret: { blob: 'x'.repeat(400) } })).status, 201, 'the files\' limits back');
  });

  it('[PCSX3] the owner gate and the second factor: who decides where secrets go, which peers are trusted, how long tokens work, who may create accounts or claim the platform', async () => {
    const OWNER = {
      'services.email.resetPasswordTemplate': 'reset-password',
      'services.email.templateLinkHosts': ['cdn.example.com'],
      'services.email.from.address': 'noreply@example.com',
      'letsEncrypt.staging': true,
      'letsEncrypt.enabled': false,
      'cmc.trustedPeers': SAMPLES['cmc.trustedPeers'],
      'cmc.allowedPeerHosts': ['partner.example'],
      'delegation.accountCreation.followRegistrationPolicy': true,
      'sharedSecrets.enabled': true,
      'setup.registrationWhilePending': 'closed',
      'setup.codeTtlHours': 24
    };
    const operator = await session('operator');
    for (const [key, value] of Object.entries(OWNER)) {
      const refused = await put(key, value, operator);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data?.permission, 'config:security', key + ': ' + JSON.stringify(refused.body));
    }
    // OAuth keys also need oauthClients:write, which an operator does not hold.
    const oauth = await put('oauth.accessTokenTTL', 900, operator);
    assert.equal(oauth.status, 403, JSON.stringify(oauth.body));
    const staleOwner = await session('owner', Date.now() - 60 * MIN);
    const owner = await session('owner');
    for (const [key, value] of Object.entries({ ...OWNER, 'oauth.accessTokenTTL': 900, 'oauth.clientMetadataDocuments.mode': 'off' })) {
      const stale = await put(key, value, staleOwner);
      assert.equal(stale.status, 403, key + ': ' + JSON.stringify(stale.body));
      assert.equal(stale.body.error.data.stepUp, true, key);
      assert.equal((await put(key, value, owner)).status, 200, key);
    }
    // A recent second factor, the operator may: the switches, the breaker, the certificates' timing, the limits.
    const STEP = {
      'services.email.sendWelcome': false,
      'services.email.maxPerHour': 100,
      'letsEncrypt.renewBeforeDays': 20,
      'delegation.accountCreation.maxPerDay': 5,
      'sharedSecrets.maxTtl': 7200,
      'cmc.memberAccess.maxTtl': 3600,
      'cmc.memberAccess.minTtl': 120,
      'cmc.memberAccess.allowNameOnly': true
    };
    const staleOperator = await session('operator', Date.now() - 60 * MIN);
    for (const [key, value] of Object.entries(STEP)) {
      const stale = await put(key, value, staleOperator);
      assert.equal(stale.status, 403, key + ': ' + JSON.stringify(stale.body));
      assert.equal(stale.body.error.data.stepUp, true, key);
      assert.equal((await put(key, value, operator)).status, 200, key);
    }
    // Neither: a budget.
    assert.equal((await put('cmc.memberAccess.chatBurst', 50, staleOperator)).status, 200);
    // A row cannot turn the mail breaker off.
    assert.equal((await put('services.email.maxPerHour', 0)).status, 400);
  });

  it('[PCSX4] what stays in the files cannot be written: transports and secrets, the issuer, what is read once elsewhere, the private hosts, the delegation guards', async () => {
    const VALUES = {
      'services.email.method': 'microservice',
      'services.email.url': 'https://mail.example.com/',
      'services.email.smtp.host': 'smtp.example.com',
      'services.email.smtp.auth.pass': 'x',
      'services.email.defaultLang': 'fr',
      'letsEncrypt.atRestKey': 'x',
      'letsEncrypt.certRenewer': true,
      'oauth.issuer': 'https://auth.example.com',
      'oauth.perUserIssuer': true,
      'oauth.refreshTokenAbsoluteTTL': 3600,
      'oauth.dpop.clockSkewSeconds': 10,
      'oauth.extensionHookTimeoutMs': 1000,
      'oauth.stateKey': 'x',
      'oauth.clientMetadataDocuments.client.scope': 'openid',
      'cmc.allowedPrivateHosts': ['10.0.0.0/8'],
      'cmc.retryLoop.enabled': false,
      'delegation.active': false,
      'setup.codeHash': 'x'
    };
    for (const [key, value] of Object.entries(VALUES)) {
      const res = await put(key, value);
      assert.equal(res.status, 404, key + ': ' + JSON.stringify(res.body));
      assert.equal(res.body.error.id, 'unknown-resource', key);
    }
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
  });

  it('[PCSX5] a core whose files turn Let\'s Encrypt on keeps it on (the row is listed as not applied there, with why); a shortest member access lifetime above the longest is refused', async () => {
    const restore = injectTestConfigSnapshot({ letsEncrypt: { enabled: true, atRestKey: Buffer.alloc(32, 3).toString('base64') } });
    try {
      const res = await put('letsEncrypt.enabled', false);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'local', JSON.stringify(res.body.entry));
      assert.equal(res.body.entry.effective, true, 'the files\' value is effective on this core');
      assert.match(res.body.entry.notApplied, /true in the files of this core.*keeps renewing/);
      assert.equal(config.get('letsEncrypt:enabled'), true);
      const read = await coreRequest.get(BASE + '/letsEncrypt.enabled').set('authorization', adminKey);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.entry.effective, true);
      assert.match(read.body.entry.notApplied, /in the files of this core/);
    } finally {
      restore();
    }
    assert.equal((await put('cmc.memberAccess.maxTtl', 3600)).status, 200);
    const wider = await put('cmc.memberAccess.minTtl', 7200);
    assert.equal(wider.status, 400, JSON.stringify(wider.body));
    assert.equal(wider.body.error.id, 'platform-config-cross-check', JSON.stringify(wider.body));
    assert.equal((await put('cmc.memberAccess.minTtl', 3600)).status, 200);
  });
});
