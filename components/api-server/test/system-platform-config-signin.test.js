/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [SYPF] the sign-in policy in the platform store, over HTTP: each family of
 * readers follows a row at the next call (password rules, failed-password
 * limits, the session and reset lifetimes, the administrator sessions, the
 * second factor); a core's own stricter value stays and the answers say so
 * (`clampedBy`, `localFloor`, `floor`, `wouldApplyHere`); the owner gate and
 * the second factor; the trusted applications (replace, pin, the lockout
 * guard of the calling portal, warnings); the lockout guard of the
 * administrators' second factor; both guards at the seed; the values a row
 * cannot hold; the history and the audit record; `secondFactor` on the
 * administrator session, after a password-only sign-in reusing the token; the
 * administrator sessions ended when the account's second factor is removed.
 */

const crypto = require('node:crypto');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { KEYS } = require('business/src/admin/store.ts');
const platformConfig = require('business/src/platformConfig/index.ts');
const { _resetMFASingletons } = require('business/src/mfa/index.ts');
const { base32Decode, totpCode } = require('business/src/mfa/totp.ts');
const { clearPasswordIpThrottle } = require('business/src/auth/passwordIpThrottle.ts');
const { injectTestConfigSnapshot, uniqueName, pollUntil } = require('test-helpers');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const BASE = '/system/admin/platform-config';
const PASSWORD = 'sypf-password-123';
const TRUSTED_ORIGIN = 'http://test.pryv.local';
// A portal outside the platform, accepted on /system once listed in portal.cors.allowedOrigins ([SYPF10]).
const OWN_ORIGIN = 'https://admin.example.com';

describe('[SYPF] sign-in policy in the platform store', function () {
  this.timeout(60000);
  let db, adminKey, coreId, config, fixtures, layer;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.platformConfig.list')) await require('api-server/src/methods/systemPlatformConfig.ts').default(app.systemAPI);
    if (!app.systemAPI.has('system.setup.getStatus')) await require('api-server/src/methods/systemAdmin.ts').default(app.systemAPI);
    // The operator's reset of a second factor ([SYPF17]): wired by the standalone server, not by initCore.
    if (!app.systemAPI.has('system.deactivateMfa')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    config = await require('@pryv/boiler').getConfig();
    adminKey = config.get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    layer = await require('storage').getStorageLayer();
    fixtures = getNewFixture();
    await reset();
  });

  async function reset () {
    for (const { key } of await db.listPlatformKvEntries(platformConfig.ROW_PREFIX)) await db.deletePlatformKv(key);
    for (const { key } of await db.listPlatformKvEntries(platformConfig.HISTORY_PREFIX)) await db.deletePlatformKv(key);
    await platformConfig.loadScope(config, db, coreId);
  }

  let restoreAfter = null;
  afterEach(async () => {
    if (restoreAfter != null) restoreAfter();
    restoreAfter = null;
    await reset();
    await _resetMFASingletons();
  });

  after(async () => {
    await reset();
    config.replaceScopeConfig('platform-store', {});
    for (const id of roleUsers) await db.deletePlatformKv('admin-role/' + id);
    await fixtures.clean();
  });

  /** An administrator session of `role` (its row written as the core writes it). */
  async function session (role, { mfaAt = Date.now(), secondFactor = true, userId = uniqueName('sypf', 20), homeCore = coreId } = {}) {
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const { token } = await sessions.createAdminSession(db, { userId, homeCore, mfaAt, now: Date.now(), ttlMs: 60 * MIN, secondFactor });
    return { auth: 'AdminSession ' + token, token, userId };
  }

  /** An account with a personal access and its session. */
  async function account () {
    const username = ('sypf' + cuid.slug()).toLowerCase();
    const user = await fixtures.user(username, { password: PASSWORD });
    const token = cuid();
    await user.access({ type: 'personal', token, name: 'pryv-test' });
    await user.session(token);
    return { username, token, userId: user.attrs.id };
  }

  /** An account signed in once (its only session and personal access come from that sign-in). */
  async function signedInAccount () {
    const username = ('sypf' + cuid.slug()).toLowerCase();
    const user = await fixtures.user(username, { password: PASSWORD });
    const res = await coreRequest.post('/' + username + '/auth/login').send({ username, password: PASSWORD, appId: 'pryv-test-no-cors' });
    assert.equal(res.status, 200, 'login: ' + JSON.stringify(res.body));
    return { username, token: res.body.token, userId: user.attrs.id };
  }

  /** An owner signed in once with the password only, and the administrator session opened from it through the routes (as the portal opens it). */
  async function portalOwner () {
    const user = await signedInAccount();
    roleUsers.push(user.userId);
    await roles.grantRole(db, user.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const auth = await openAdminSession(user);
    assert.equal(await sessionSecondFactor(auth), false, 'its sign-in passed no second factor');
    return { ...user, auth };
  }
  const ENROL_WARNING = /enrol one in the account app before your next sign-in/;

  const put = (key, value, auth = adminKey, origin = null) => {
    const req = coreRequest.put(BASE + '/' + key).set('authorization', auth);
    return (origin != null ? req.set('Origin', origin) : req).send({ value });
  };
  const dryRun = (key, value) => coreRequest.put(BASE + '/' + key).set('authorization', adminKey).send({ value, validateOnly: true });
  // Forced: `auth.trustedApps` is required at boot (its own guard, [SYPC29]); the guards tested here come first.
  const del = (key, auth = adminKey, origin = null) => {
    const req = coreRequest.delete(BASE + '/' + key + '?force=true').set('authorization', auth);
    return origin != null ? req.set('Origin', origin) : req;
  };
  const changePassword = (user, oldPassword, newPassword) =>
    coreRequest.post('/' + user.username + '/account/change-password').set('authorization', user.token).send({ oldPassword, newPassword });
  const login = (username, password, { origin = TRUSTED_ORIGIN, appId = 'pryv-test', from = null } = {}) => {
    const req = coreRequest.post('/' + username + '/auth/login').set('Origin', origin);
    return (from != null ? req.set('X-Forwarded-For', from) : req).send({ username, password, appId });
  };
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 10000, `${label}: ${actual} is not near ${expected}`);
  const call = (fn) => new Promise((resolve, reject) => fn((err, res) => err ? reject(err) : resolve(res)));

  it('[SYPF1] a password-rule row applies at the next call: a new password shorter than it is refused, accepted once the row is removed', async () => {
    const user = await account();
    assert.equal((await put('auth.passwordComplexityMinLength', 16)).status, 200);
    const refused = await changePassword(user, PASSWORD, 'short-pass-1');
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal((await del('auth.passwordComplexityMinLength')).status, 200);
    const ok = await changePassword(user, PASSWORD, 'short-pass-1');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('[SYPF2] a failed-password limit row applies at the next sign-in: with no free failure, the second wrong password is delayed', async () => {
    const user = await account();
    assert.equal((await put('auth.passwordAttempts.freeFailures', 0)).status, 200);
    assert.equal((await put('auth.passwordAttempts.baseSeconds', 60)).status, 200);
    assert.equal((await login(user.username, 'wrong-1')).status, 401);
    const delayed = await login(user.username, 'wrong-2');
    assert.equal(delayed.status, 429, JSON.stringify(delayed.body));
    assert.equal(delayed.body.error.id, 'too-many-attempts');
  });

  it('[SYPF3] the per-address budget row applies over a core whose files switch it off (0): past it the address is refused', async () => {
    const from = '198.51.100.211';
    const perIp = { maxFailures: 3, windowSeconds: 900 };
    await clearPasswordIpThrottle([from], perIp);
    try {
      const user = await account();
      assert.equal(config.get('auth:passwordAttempts:perIp:maxFailures'), 0, 'the test files switch it off');
      const res = await put('auth.passwordAttempts.perIp.maxFailures', 3);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'platform-db', '0 (off) in the files is no minimum');
      for (let i = 0; i < 3; i++) assert.equal((await login(user.username, 'wrong-' + i, { from })).status, 401);
      const refused = await login(user.username, PASSWORD, { from });
      assert.equal(refused.status, 429, JSON.stringify(refused.body));
      assert.match(refused.body.error.message, /from this address/);
    } finally {
      await clearPasswordIpThrottle([from], perIp);
    }
  });

  it('[SYPF4] the session and password-reset lifetimes follow the rows: a new session, a touch, a new reset request', async () => {
    const user = await account();
    const sessionOf = async (username) => {
      const docs = await call((cb) => layer.sessions.exportAll(cb));
      const mine = docs.filter((d) => d.data?.username === username).map((d) => new Date(d.expires).getTime());
      return Math.max(...mine);
    };
    assert.equal((await put('auth.sessionMaxAge', DAY)).status, 200);
    const signedIn = await signedInAccount();
    near(await sessionOf(signedIn.username), Date.now() + DAY, 'a session opened after the row');
    assert.equal((await put('auth.sessionMaxAge', 2 * DAY)).status, 200);
    assert.equal((await coreRequest.get('/' + signedIn.username + '/access-info').set('authorization', signedIn.token)).status, 200);
    const touched = await pollUntil(() => sessionOf(signedIn.username), (expires) => Math.abs(expires - (Date.now() + 2 * DAY)) < 10000, { timeoutMs: 5000 });
    near(touched, Date.now() + 2 * DAY, 'touched by its use after the change');

    await call((cb) => layer.passwordResetRequests.clearAll(cb));
    assert.equal((await put('auth.passwordResetRequestMaxAge', 10 * MIN)).status, 200);
    const asked = await coreRequest.post('/' + user.username + '/account/request-password-reset').set('Origin', TRUSTED_ORIGIN).send({ appId: 'pryv-test' });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const requests = await call((cb) => layer.passwordResetRequests.exportAll(cb));
    assert.equal(requests.length, 1, JSON.stringify(requests));
    near(new Date(requests[0].expires).getTime(), Date.now() + 10 * MIN, 'a reset request made after the row');
    await call((cb) => layer.passwordResetRequests.clearAll(cb));
  });

  it('[SYPF5] the administrator session rows: a session opened after the lifetime row ends with it; a step-up older than the step-up row is refused', async () => {
    const user = await account();
    roleUsers.push(user.userId);
    await roles.grantRole(db, user.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const kv = require('messages/src/cluster_kv.ts').clientFor();
    await sessions.recordMfaSignIn(kv, { token: user.token, userId: user.userId, now: Date.now(), ttlMs: 60 * MIN });
    assert.equal((await put('admin.session.ttlMinutes', 30)).status, 200);
    const opened = await coreRequest.post('/system/admin/session').set('authorization', user.token).send({ username: user.username });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    near(opened.body.adminSession.expiresAt, Date.now() + 30 * MIN, 'the row\'s lifetime');
    // A step-up 4 minutes old: fresh under the default (5), not under a row of 3.
    const owner = await session('owner', { mfaAt: Date.now() - 4 * MIN });
    assert.equal((await put('auth.passwordComplexityMinLength', 10, owner.auth)).status, 200);
    assert.equal((await put('admin.session.stepUpMinutes', 3)).status, 200);
    const stale = await put('auth.passwordComplexityMinLength', 12, owner.auth);
    assert.equal(stale.status, 403, JSON.stringify(stale.body));
    assert.equal(stale.body.error.data.stepUp, true);
  });

  it('[SYPF6] the second-factor rows: a pending session refused past the per-session row; the second factor turned on over files that turn it off', async () => {
    const user = await account();
    const act = await coreRequest.post('/' + user.username + '/mfa/activate').set('authorization', user.token).send({});
    assert.equal(act.status, 200, JSON.stringify(act.body));
    const left = 30 - (Math.floor(Date.now() / 1000) % 30);
    if (left < 5) await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
    const now = Math.floor(Date.now() / 1000);
    const previous = totpCode(base32Decode(act.body.secret), { time: now - 30, periodSeconds: 30, digits: 6 });
    const confirm = await coreRequest.post('/' + user.username + '/mfa/confirm').set('authorization', act.body.mfaToken).send({ code: previous });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal((await put('services.mfa.attempts.perSession', 1)).status, 200);
    const pending = await login(user.username, PASSWORD);
    assert.ok(pending.body.mfaToken != null, JSON.stringify(pending.body));
    // The first wrong code already reaches the row's limit (the default allows 5: a wrong code answers 400).
    const first = await coreRequest.post('/' + user.username + '/mfa/verify').set('authorization', pending.body.mfaToken).send({ code: '000000' });
    assert.equal(first.status, 401, JSON.stringify(first.body));
    assert.match(first.body.error.message, /Too many failed MFA attempts/);

    const restore = injectTestConfigSnapshot({ services: { mfa: { active: false } } });
    try {
      await _resetMFASingletons();
      // Turned on from the portal: an owner of this core, whose sign-in here could pass no second factor.
      const other = await portalOwner();
      assert.equal((await coreRequest.post('/' + other.username + '/mfa/activate').set('authorization', other.token).send({})).status, 503, 'off in the files');
      const res = await put('services.mfa.active', true, other.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.entry.source, 'platform-db');
      assert.ok(res.body.warnings?.some((w) => ENROL_WARNING.test(w)), JSON.stringify(res.body));
      await _resetMFASingletons();
      const on = await coreRequest.post('/' + other.username + '/mfa/activate').set('authorization', other.token).send({});
      assert.equal(on.status, 200, 'turned on by the row: ' + JSON.stringify(on.body));
    } finally {
      restore();
    }
  });

  it('[SYPF7] a core\'s own stricter value stays: the row is written, listed with clampedBy, localFloor and the order, the core checks its own; a stricter row applies', async () => {
    const restore = injectTestConfigSnapshot({ auth: { passwordComplexityMinLength: 12 } });
    try {
      const res = await put('auth.passwordComplexityMinLength', 8);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const entry = res.body.entry;
      assert.equal(entry.source, 'local');
      assert.equal(entry.effective, 12);
      assert.equal(entry.value, 8);
      assert.deepEqual(entry.clampedBy, { local: 12 });
      assert.deepEqual(entry.localFloor, { value: 12 });
      assert.deepEqual(entry.floor, { stricter: 'higher' });
      assert.match(entry.notApplied, /12 in the files of this core, stricter than 8/);
      const user = await account();
      assert.equal((await changePassword(user, PASSWORD, 'ten-chars1')).status, 400, 'this core still asks 12');
      const listed = (await coreRequest.get(BASE).set('authorization', adminKey)).body.entries.find((e) => e.key === 'auth.passwordComplexityMinLength');
      assert.deepEqual(listed.clampedBy, { local: 12 });
      const stricter = await put('auth.passwordComplexityMinLength', 14);
      assert.equal(stricter.status, 200);
      assert.equal(stricter.body.entry.source, 'platform-db');
      assert.equal(stricter.body.entry.effective, 14);
      assert.deepEqual(stricter.body.entry.localOverride, { value: 12 });
      assert.equal(stricter.body.entry.clampedBy, undefined);
      assert.equal((await changePassword(user, PASSWORD, 'thirteen-chr1')).status, 400, 'the row asks 14');
    } finally {
      restore();
    }
    // Without a value of its own (the shipped default only): no localFloor, the order still answered.
    const plain = (await coreRequest.get(BASE + '/auth.sessionMaxAge').set('authorization', adminKey)).body.entry;
    assert.deepEqual(plain.floor, { stricter: 'lower' });
    assert.equal(plain.localFloor, undefined);
    const zero = (await coreRequest.get(BASE + '/auth.passwordAttempts.perIp.maxFailures').set('authorization', adminKey)).body.entry;
    assert.deepEqual(zero.floor, { stricter: 'lower', zeroIsOff: true });
    assert.deepEqual(zero.localFloor, { value: 0 }, 'the test files set 0');
  });

  it('[SYPF8] the dry run says whether this core would apply the value', async () => {
    const restore = injectTestConfigSnapshot({ auth: { passwordComplexityMinLength: 12 } });
    try {
      const laxer = await dryRun('auth.passwordComplexityMinLength', 8);
      assert.equal(laxer.status, 200, JSON.stringify(laxer.body));
      assert.equal(laxer.body.wouldApplyHere, false);
      assert.deepEqual(laxer.body.clampedBy, { local: 12 });
      assert.match(laxer.body.notApplied, /stricter than 8/);
      const stricter = await dryRun('auth.passwordComplexityMinLength', 13);
      assert.equal(stricter.body.wouldApplyHere, true);
      assert.equal(stricter.body.clampedBy, undefined);
    } finally {
      restore();
    }
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
  });

  it('[SYPF9] owner-only and step-up on every family', async () => {
    const SAMPLE = {
      'auth.passwordComplexityMinLength': 10,
      'auth.passwordAttempts.maxSeconds': 600,
      'auth.sessionMaxAge': 7 * DAY,
      'auth.trustedApps': '*@' + OWN_ORIGIN + ', pryv-test@' + TRUSTED_ORIGIN,
      'admin.session.stepUpMinutes': 5,
      'services.mfa.attempts.perSession': 4
    };
    const operator = await session('operator');
    const staleOwner = await session('owner', { mfaAt: Date.now() - 60 * MIN });
    const owner = await session('owner');
    for (const [key, value] of Object.entries(SAMPLE)) {
      const refused = await put(key, value, operator.auth);
      assert.equal(refused.status, 403, key + ': ' + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data?.permission, 'config:security', key);
      const stale = await put(key, value, staleOwner.auth);
      assert.equal(stale.status, 403, key + ': ' + JSON.stringify(stale.body));
      assert.equal(stale.body.error.data.stepUp, true, key);
      assert.equal((await put(key, value, owner.auth)).status, 200, key);
    }
  });

  it('[SYPF10] the trusted applications: replaced whole, the lockout guard of the calling portal, warnings, an any-origin entry refused, a core that pins its own', async () => {
    restoreAfter = injectTestConfigSnapshot({ portal: { cors: { allowedOrigins: [OWN_ORIGIN] } } });
    const owner = await session('owner');
    // Without an entry for the portal calling from this origin: refused.
    const locked = await put('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN, owner.auth, OWN_ORIGIN);
    assert.equal(locked.status, 409, JSON.stringify(locked.body));
    assert.equal(locked.body.error.id, 'would-lock-out');
    assert.deepEqual(locked.body.error.data, { key: 'auth.trustedApps', origin: OWN_ORIGIN, appId: 'pryv-platform-portal' });
    // A `*` app id from that origin keeps it; the admin key is bound to no origin.
    const kept = await put('auth.trustedApps', '*@' + OWN_ORIGIN + ', pryv-test@http://other.example.com', owner.auth, OWN_ORIGIN);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(config.get('auth:trustedApps'), '*@' + OWN_ORIGIN + ', pryv-test@http://other.example.com', 'replaced whole');
    // The browser sign-in follows the row at the next call.
    const user = await account();
    assert.equal((await login(user.username, PASSWORD, { origin: 'http://other.example.com' })).status, 200, 'an origin the row adds');
    assert.equal((await login(user.username, PASSWORD)).status, 401, 'an origin the row drops');
    assert.equal((await put('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN)).status, 200, 'the admin key');
    // The removal: checked on this core's files, which do not trust the portal from this origin.
    const removal = await del('auth.trustedApps', owner.auth, OWN_ORIGIN);
    assert.equal(removal.status, 409, JSON.stringify(removal.body));
    // Files that trust it: the removal is accepted.
    const trusting = injectTestConfigSnapshot({ auth: { trustedApps: '*@' + OWN_ORIGIN + ', pryv-test@' + TRUSTED_ORIGIN } });
    let removed;
    try {
      removed = await del('auth.trustedApps', owner.auth, OWN_ORIGIN);
    } finally {
      trusting();
    }
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.deleted, true);
    assert.ok(removed.body.warnings?.length === 1 && /its own files/.test(removed.body.warnings[0]), JSON.stringify(removed.body));
    // Warnings: a sign-in page this core links to whose origin no entry trusts.
    const pages = injectTestConfigSnapshot({ service: { account: 'https://account.example.com/' } });
    try {
      const warned = await dryRun('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN);
      assert.equal(warned.status, 200, JSON.stringify(warned.body));
      assert.ok(warned.body.warnings.some((w) => w.includes('https://account.example.com')), JSON.stringify(warned.body));
      const quiet = await dryRun('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN + ', *@https://account.example.com');
      assert.equal(quiet.body.warnings, undefined, JSON.stringify(quiet.body));
    } finally {
      pages();
    }
    // An entry that trusts every origin is refused in a row.
    for (const value of ['pryv-test@*', '*@*', 'a@https://x.example.com, b@*']) {
      const any = await put('auth.trustedApps', value);
      assert.equal(any.status, 400, value + ': ' + JSON.stringify(any.body));
    }
    // A core that pins the key: the row is not loaded, the files' list stays, a write through it is refused, a removal is not.
    assert.equal((await put('auth.trustedApps', 'pryv-test@http://other.example.com')).status, 200);
    const pin = injectTestConfigSnapshot({ platform: { configStore: { localOnly: ['auth.trustedApps'] } } });
    try {
      await platformConfig.loadScope(config, db, coreId);
      const entry = (await coreRequest.get(BASE + '/auth.trustedApps').set('authorization', adminKey)).body.entry;
      assert.equal(entry.pinnedLocal, true);
      assert.equal(entry.source, 'local');
      assert.ok(entry.notApplied != null);
      assert.equal((await login(user.username, PASSWORD)).status, 200, 'the files\' list');
      const refused = await put('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.id, 'platform-config-pinned');
      assert.equal((await del('auth.trustedApps')).status, 200);
    } finally {
      pin();
    }
  });

  it('[SYPF11] the administrators\' second factor: turning it on is refused to a session whose sign-in did not pass one, accepted after a step-up with it', async () => {
    const restore = injectTestConfigSnapshot({ admin: { session: { requireMfa: false } } });
    try {
      const noFactor = await session('owner', { secondFactor: false });
      const refused = await put('admin.session.requireMfa', true, noFactor.auth);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.id, 'would-lock-out');
      assert.match(refused.body.error.message, /sign in again with your second factor/);
      // A session written before the field was recorded reads as without.
      const older = await session('owner');
      const raw = (await db.getAccessState(KEYS.adminSessionPrefix + crypto.createHash('sha256').update(older.token).digest('hex')));
      assert.ok(raw != null, 'the session row is found');
      const { secondFactor, ...row } = raw.value;
      assert.equal(secondFactor, true);
      await db.setAccessState(KEYS.adminSessionPrefix + crypto.createHash('sha256').update(older.token).digest('hex'), row, raw.expiresAt);
      assert.equal((await put('admin.session.requireMfa', true, older.auth)).status, 409, 'a row without the field');
      // Through the routes: a session opened with the password only, then a step-up with the second factor.
      const user = await signedInAccount();
      roleUsers.push(user.userId);
      await roles.grantRole(db, user.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
      const signedIn = { body: { token: user.token } };
      const opened = await coreRequest.post('/system/admin/session').set('authorization', signedIn.body.token).send({ username: user.username });
      assert.equal(opened.status, 201, JSON.stringify(opened.body));
      const asOpened = 'AdminSession ' + opened.body.adminSession.token;
      assert.equal((await put('admin.session.requireMfa', true, asOpened)).status, 409, 'opened without a second factor');
      const kv = require('messages/src/cluster_kv.ts').clientFor();
      await sessions.recordMfaSignIn(kv, { token: signedIn.body.token, userId: user.userId, now: Date.now(), ttlMs: 60 * MIN });
      const up = await coreRequest.post('/system/admin/session/step-up').set('authorization', asOpened).send({ personalToken: signedIn.body.token });
      assert.equal(up.status, 200, JSON.stringify(up.body));
      const accepted = await put('admin.session.requireMfa', true, asOpened);
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal((await del('admin.session.requireMfa')).status, 200);
      assert.equal((await put('admin.session.requireMfa', true)).status, 200, 'the admin key');
    } finally {
      restore();
    }
    // The other key of the switch, where the second factor is off on this core: no sign-in here can pass one.
    const mfaOff = injectTestConfigSnapshot({ services: { mfa: { active: false } } });
    try {
      // A session opened through the routes, as the portal opens it: it may turn the second factor on
      // (with a warning), not off, and it may not require it of administrators.
      const portal = await portalOwner();
      const other = await put('admin.session.requireMfa', true, portal.auth);
      assert.equal(other.status, 409, JSON.stringify(other.body));
      assert.deepEqual(other.body.error.data, { key: 'admin.session.requireMfa', secondFactor: false });
      assert.equal((await put('services.mfa.active', false, portal.auth)).status, 400, 'a row may not turn it off');
      const dry = await coreRequest.put(BASE + '/services.mfa.active').set('authorization', portal.auth).send({ value: true, validateOnly: true });
      assert.equal(dry.status, 200, JSON.stringify(dry.body));
      assert.ok(dry.body.warnings?.some((w) => ENROL_WARNING.test(w)), 'the dry run warns: ' + JSON.stringify(dry.body));
      const on = await put('services.mfa.active', true, portal.auth);
      assert.equal(on.status, 200, JSON.stringify(on.body));
      assert.ok(on.body.warnings?.some((w) => ENROL_WARNING.test(w)), JSON.stringify(on.body));
      assert.equal((await del('services.mfa.active')).status, 200);
      // A session of another home core: it may have passed one there, the guard keeps the refusal.
      const elsewhere = await session('owner', { secondFactor: false, homeCore: 'sypf-other-core' });
      const refusedElsewhere = await put('services.mfa.active', true, elsewhere.auth);
      assert.equal(refusedElsewhere.status, 409, JSON.stringify(refusedElsewhere.body));
      const withFactor = await session('owner');
      const plain = await put('services.mfa.active', true, withFactor.auth);
      assert.equal(plain.status, 200, JSON.stringify(plain.body));
      assert.equal(plain.body.warnings, undefined, 'no warning for a session with a second factor');
      assert.equal((await del('services.mfa.active')).status, 200);
    } finally {
      mfaOff();
    }
    // Where the second factor is on (the shipped default; not required of administrators here, so the
    // portal opens a session without one), a session without one may not write it either.
    assert.equal((await del('admin.session.requireMfa')).status, 200, 'the row written above goes');
    const notRequired = injectTestConfigSnapshot({ admin: { session: { requireMfa: false } } });
    try {
      const portalOn = await portalOwner();
      const refusedOn = await put('services.mfa.active', true, portalOn.auth);
      assert.equal(refusedOn.status, 409, JSON.stringify(refusedOn.body));
      assert.deepEqual(refusedOn.body.error.data, { key: 'services.mfa.active', secondFactor: false });
    } finally {
      notRequired();
    }
    // Where this core already requires one, a session without may not write it either (its row requires
    // one on every core that applies it, the home core included); the removal is accepted.
    const noFactor = await session('owner', { secondFactor: false });
    const again = await put('admin.session.requireMfa', true, noFactor.auth);
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.deepEqual(again.body.error.data, { key: 'admin.session.requireMfa', secondFactor: false });
    assert.equal((await put('admin.session.requireMfa', true)).status, 200, 'the admin key');
    assert.equal((await del('admin.session.requireMfa', noFactor.auth)).status, 200, 'the removal');
  });

  it('[SYPF12] what a row cannot say: a limiter off, the second factor off, an expiry within 30 days', async () => {
    const VALUES = {
      'auth.passwordAttempts.maxSeconds': 0,
      'auth.passwordAttempts.baseSeconds': 0,
      'auth.passwordAttempts.perIp.maxFailures': 0,
      'services.mfa.attempts.backoff.maxSeconds': 0,
      'services.mfa.active': false,
      'services.mfa.methods.totp.active': false,
      'services.mfa.allowLoginWhenMethodInactive': true,
      'admin.session.requireMfa': false,
      'auth.passwordAgeMaxDays': 10
    };
    for (const [key, value] of Object.entries(VALUES)) {
      const res = await put(key, value);
      assert.equal(res.status, 400, key + ': ' + JSON.stringify(res.body));
    }
    // An expiry needs the password-reset mail on this core (off in the test files).
    const expiry = await put('auth.passwordAgeMaxDays', 90);
    assert.equal(expiry.status, 400, JSON.stringify(expiry.body));
    assert.equal(expiry.body.error.id, 'platform-config-cross-check');
    assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
  });

  it('[SYPF13] the history and the audit record keep the values in clear, and a change is reverted with the same checks', async () => {
    const audited = config.get('audit:active') === true;
    const audit = require('audit').default;
    const original = audit.validApiCall;
    const records = [];
    audit.validApiCall = async function (context, result) {
      if (context.methodId === 'system.platformConfig.set' && audit.filter.isAudited(context.methodId)) records.push(context.auditIntegrityPayload);
      return await original.call(this, context, result);
    };
    try {
      assert.equal((await put('auth.passwordComplexityMinLength', 10)).status, 200);
      assert.equal((await put('auth.passwordComplexityMinLength', 12)).status, 200);
      const expected = audited ? 2 : 0;
      for (let i = 0; i < 20 && records.length < expected; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      audit.validApiCall = original;
    }
    if (audited) {
      assert.equal(records.length, 2, JSON.stringify(records));
      const { key, before, after, changed } = records[1];
      assert.deepEqual({ key, before, after, changed }, { key: 'auth.passwordComplexityMinLength', before: 10, after: 12, changed: true }, 'in clear');
    }
    const history = await coreRequest.get(BASE + '/history').set('authorization', adminKey);
    assert.equal(history.status, 200);
    const last = history.body.entries[0].changes[0];
    assert.deepEqual(last, { key: 'auth.passwordComplexityMinLength', before: { value: 10 }, after: { value: 12 }, revertible: true });
    assert.equal((await put('auth.passwordComplexityMinLength', last.before.value)).status, 200);
    assert.equal(config.get('auth:passwordComplexityMinLength'), 10);
  });

  it('[SYPF14] the seed runs the guards that speak for the other cores: the trusted apps it would copy must trust the calling portal; a session without a second factor may not seed the second-factor policy', async () => {
    restoreAfter = injectTestConfigSnapshot({ portal: { cors: { allowedOrigins: [OWN_ORIGIN] } } });
    const seed = (keys, auth, origin = null) => {
      const req = coreRequest.post(BASE + '/seed').set('authorization', auth);
      return (origin != null ? req.set('Origin', origin) : req).send({ keys });
    };
    const owner = await session('owner');
    // This core's files do not trust the portal from the calling origin: the seed would lock it out on the other cores.
    const untrusting = injectTestConfigSnapshot({ auth: { trustedApps: 'pryv-test@' + TRUSTED_ORIGIN } });
    try {
      const locked = await seed(['auth.trustedApps'], owner.auth, OWN_ORIGIN);
      assert.equal(locked.status, 409, JSON.stringify(locked.body));
      assert.equal(locked.body.error.id, 'would-lock-out');
      assert.deepEqual(locked.body.error.data, { key: 'auth.trustedApps', origin: OWN_ORIGIN, appId: 'pryv-platform-portal' });
      assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
    } finally {
      untrusting();
    }
    const trusting = injectTestConfigSnapshot({ auth: { trustedApps: '*@' + OWN_ORIGIN + ', pryv-test@' + TRUSTED_ORIGIN } });
    try {
      const seeded = await seed(['auth.trustedApps'], owner.auth, OWN_ORIGIN);
      assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
      assert.deepEqual(seeded.body.written, ['auth.trustedApps']);
    } finally {
      trusting();
    }
    await reset();
    // The administrators' second factor: a seed writes its strict value, as a PUT does.
    const required = injectTestConfigSnapshot({ admin: { session: { requireMfa: true } } });
    try {
      const noFactor = await session('owner', { secondFactor: false });
      const refused = await seed(['admin.session.requireMfa'], noFactor.auth);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.deepEqual(refused.body.error.data, { key: 'admin.session.requireMfa', secondFactor: false });
      assert.deepEqual(await platformConfig.listEntries(db), [], 'nothing written');
      const withFactor = await seed(['admin.session.requireMfa'], owner.auth);
      assert.equal(withFactor.status, 200, JSON.stringify(withFactor.body));
      assert.deepEqual(withFactor.body.written, ['admin.session.requireMfa']);
    } finally {
      required();
    }
  });

  it('[SYPF15] a limiter row laxer than the shipped default and a near-any trusted app are refused; the administrator session answers whether its sign-in passed a second factor', async () => {
    for (const [key, value] of [['auth.passwordAttempts.freeFailures', 6], ['auth.passwordAttempts.maxSeconds', 299], ['auth.passwordAttempts.perIp.maxFailures', 31],
      ['services.mfa.attempts.perSession', 6], ['services.mfa.attempts.backoff.maxSeconds', 299], ['auth.trustedApps', '*@https://*.com'],
      ['auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN + ', a@https://*.github.io'], ['auth.trustedApps', 'a@https://*.me.uk']]) {
      const res = await put(key, value);
      assert.equal(res.status, 400, key + ': ' + JSON.stringify(res.body));
    }
    // A wildcard entry accepted is named in the answer's warnings.
    const wild = await dryRun('auth.trustedApps', 'pryv-test@' + TRUSTED_ORIGIN + ', a@https://*.example.org');
    assert.equal(wild.status, 200, JSON.stringify(wild.body));
    assert.ok(wild.body.warnings?.some((w) => /the entry of a trusts every host under example\.org/.test(w)), JSON.stringify(wild.body));
    assert.equal((await put('auth.passwordAttempts.freeFailures', 5)).status, 200, 'the shipped default');
    for (const secondFactor of [false, true]) {
      const s = await session('owner', { secondFactor });
      const res = await coreRequest.get('/system/admin/session').set('authorization', s.auth);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.adminSession.secondFactor, secondFactor);
    }
  });

  /**
   * An owner account enrolled with TOTP, then signed in with its second factor: its released token.
   * `viaLogin`: the account's first session comes from a sign-in (`auth.login`, so it records the
   * account id and later sign-ins of the app reuse it as it stands), not from the fixtures.
   */
  async function signedInWithSecondFactor ({ viaLogin = false } = {}) {
    let user;
    if (viaLogin) {
      const username = ('sypf' + cuid.slug()).toLowerCase();
      const created = await fixtures.user(username, { password: PASSWORD });
      const first = await login(username, PASSWORD);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      user = { username, token: first.body.token, userId: created.attrs.id };
    } else {
      user = await account();
    }
    roleUsers.push(user.userId);
    await roles.grantRole(db, user.userId, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    const act = await coreRequest.post('/' + user.username + '/mfa/activate').set('authorization', user.token).send({});
    assert.equal(act.status, 200, JSON.stringify(act.body));
    // The confirm uses the previous step's code, leaving the current one to the verify.
    const left = 30 - (Math.floor(Date.now() / 1000) % 30);
    if (left < 5) await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
    const now = Math.floor(Date.now() / 1000);
    const code = (offset) => totpCode(base32Decode(act.body.secret), { time: now + offset * 30, periodSeconds: 30, digits: 6 });
    const confirm = await coreRequest.post('/' + user.username + '/mfa/confirm').set('authorization', act.body.mfaToken).send({ code: code(-1) });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const pending = await login(user.username, PASSWORD);
    assert.ok(pending.body.mfaToken != null, JSON.stringify(pending.body));
    const verify = await coreRequest.post('/' + user.username + '/mfa/verify').set('authorization', pending.body.mfaToken).send({ code: code(0) });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    if (viaLogin) assert.equal(verify.body.token, user.token, 'the session of the first sign-in is reused');
    const kv = require('messages/src/cluster_kv.ts').clientFor();
    assert.ok(await sessions.mfaSignInAt(kv, { token: verify.body.token, userId: user.userId }) != null, 'the second factor is stamped');
    return { ...user, token: verify.body.token, kv, recoveryCodes: confirm.body.recoveryCodes };
  }

  const openAdminSession = async (user) => {
    const opened = await coreRequest.post('/system/admin/session').set('authorization', user.token).send({ username: user.username });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    return 'AdminSession ' + opened.body.adminSession.token;
  };
  const sessionSecondFactor = async (auth) => {
    const res = await coreRequest.get('/system/admin/session').set('authorization', auth);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.adminSession.secondFactor;
  };

  it('[SYPF16] a later password-only sign-in that gets the same token back does not keep the second-factor stamp of the earlier one', async () => {
    // Both ways a sign-in gets the token back: the app's live session reused as it stands (the usual one: the
    // account's session comes from auth.login), and the token already on the access adopted (a session opened
    // by the fixtures, which records no account id, is not matched).
    for (const viaLogin of [true, false]) {
      const how = viaLogin ? 'session reused: ' : 'token adopted: ';
      const user = await signedInWithSecondFactor({ viaLogin });
      assert.equal(await sessionSecondFactor(await openAdminSession(user)), true, how + 'opened from the sign-in with the second factor');
      // The second factor is no longer asked for at sign-in (switched off for the platform; read at each
      // sign-in). No _resetMFASingletons here: it empties the whole core-local store, the stamp included.
      const restore = injectTestConfigSnapshot({ services: { mfa: { active: false } } });
      try {
        const again = await login(user.username, PASSWORD);
        assert.equal(again.status, 200, how + JSON.stringify(again.body));
        assert.equal(again.body.token, user.token, how + 'same token');
        assert.equal(await sessionSecondFactor(await openAdminSession(user)), false, how + 'a session opened from it reads no second factor');
      } finally {
        restore();
      }
      // The second factor on again, and required of administrators: the token's last sign-in passed none.
      const refused = await coreRequest.post('/system/admin/session').set('authorization', user.token).send({ username: user.username });
      assert.equal(refused.status, 403, how + JSON.stringify(refused.body));
      assert.equal(refused.body.error.data.mfaRequired, true, how);
    }
  });

  it('[SYPF17] removing the second factor (mfa.deactivate, mfa.recover, the operator\'s reset) clears its stamp and ends the account\'s administrator sessions', async () => {
    const REMOVALS = {
      'mfa.deactivate': (user) => coreRequest.post('/' + user.username + '/mfa/deactivate').set('authorization', user.token).send({ password: PASSWORD }),
      'mfa.recover': (user) => coreRequest.post('/' + user.username + '/mfa/recover').send({ username: user.username, password: PASSWORD, recoveryCode: user.recoveryCodes[0] }),
      'system.deactivateMfa': (user) => coreRequest.delete('/system/users/' + user.username + '/mfa').set('authorization', adminKey)
    };
    for (const [how, remove] of Object.entries(REMOVALS)) {
      const user = await signedInWithSecondFactor();
      const opened = await openAdminSession(user);
      assert.equal(await sessionSecondFactor(opened), true, how + ': opened from the sign-in with the second factor');
      const off = await remove(user);
      assert.ok(off.status === 200 || off.status === 204, how + ': ' + JSON.stringify(off.body));
      assert.equal(await sessions.mfaSignInAt(user.kv, { token: user.token, userId: user.userId }), null, how + ': the stamp is cleared');
      const ended = await coreRequest.get('/system/admin/session').set('authorization', opened);
      assert.equal(ended.status, 404, how + ': the session opened before is ended: ' + JSON.stringify(ended.body));
      assert.equal((await put('admin.session.requireMfa', true, opened)).status, 404, how + ': it writes nothing');
      // Administrators need a second factor here: none is left to open a new session with.
      const reopened = await coreRequest.post('/system/admin/session').set('authorization', user.token).send({ username: user.username });
      assert.equal(reopened.status, 403, how + ': ' + JSON.stringify(reopened.body));
      assert.equal(reopened.body.error.data.mfaRequired, true, how);
    }
  });
});
