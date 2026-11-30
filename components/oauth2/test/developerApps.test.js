/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ODEV] OAuth2 developer space: the registration a developer may set, the
 * settings (terms, limits, the public policy), and the acts of the developer
 * API (create, submit, withdraw, delete, rotate the secret, testers, the
 * publisher request, the account deletion) against an in-memory platform
 * store and a toy grammar.
 */

const assert = require('node:assert/strict');
const extension = require('../src/extension.ts');
const cv = require('../src/clientValidation.ts');
const { getClient, persistClient, checkedClientRow } = require('../src/clientRegistry.ts');
const storage = require('../src/storage.ts');
const { approveClient, setClientStatus } = require('../src/clientReview.ts');
const { parseRegistration, applyRegistration } = require('../src/developer/registration.ts');
const devConfig = require('../src/developer/config.ts');
const apps = require('../src/developer/apps.ts');
const pub = require('../src/developer/publisher.ts');
const { deleteDeveloperAccount, removeTesterEverywhere, renameTesterEverywhere } = require('../src/developer/lifecycle.ts');

const REDIRECT = 'https://app.example.com/cb';
const AUD = 'https://resource.example.com/base';
const OWNER = { userId: 'u-owner', username: 'owner-one' };
const DELEGATE = { userId: 'u-owner', username: 'owner-one', delegate: { relId: 'rel-carer-1', username: 'carer', hostSlug: 'x-pryv-me' } };
const OTHER = { userId: 'u-other', username: 'other-one' };

const toy = {
  apiVersion: 1,
  name: 'toy-dev',
  scopeGrammar: {
    parse (s) {
      const tokens = s.split(/\s+/).filter((t) => t !== '');
      for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

function fakePlatform () {
  const kv = new Map();
  const counters = new Map();
  return {
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
    async bumpWindowedCounter (k, max, windowMs, now) {
      const c = counters.get(k);
      if (c == null || c.until <= now) { counters.set(k, { n: 1, until: now + windowMs }); return null; }
      if (c.n >= max) return c.until;
      c.n++;
      return null;
    },
    async releaseWindowedCounter (k) { const c = counters.get(k); if (c != null && c.n > 0) c.n--; },
    _kv: kv,
    _counters: counters,
  };
}

function config (values = {}) {
  const m = { 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD] }, ...values };
  return { get: (k) => lookup(m, k) };
}
function lookup (m, k) {
  if (k in m) return m[k];
  // `oauth:clientRegistration:limits` read from the block.
  const parts = k.split(':');
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join(':');
    if (head in m) {
      let v = m[head];
      for (const p of parts.slice(i)) v = v?.[p];
      return v;
    }
  }
  return undefined;
}

const REG = { name: 'My app', redirectUris: [REDIRECT], scope: ['read/a'], allowedAudiences: [AUD] };

describe('[ODEV] developer space', function () {
  this.timeout(20000);
  before(() => { extension.setExtension(toy); cv._resetForTests(); });
  after(() => { extension._resetForTests(); });

  describe('[ODEVR] registration and settings', function () {
    it('[ODEVR1] a registration: the developer fields only, defaults set, operator exceptions and regions refused', () => {
      const ok = parseRegistration(REG);
      assert.deepEqual(ok.problems, []);
      assert.deepEqual(ok.registration.grantTypes, ['authorization_code', 'refresh_token']);
      assert.equal(ok.registration.tokenEndpointAuthMethod, 'none');
      assert.deepEqual(parseRegistration({ ...REG, scope: 'read/a read/b read/a' }).registration.scope, ['read/a', 'read/b']);
      for (const extra of [{ regions: ['eu'] }, { canIntrospect: true }, { allowFeatures: ['webhooks'] }, { owner: { userId: 'x' } },
        { clientSecretHash: 'h' }, { status: 'active' }, { validation: {} }, { testers: ['a'] }, { kind: 'app-account' }]) {
        assert.match(parseRegistration({ ...REG, ...extra }).problems.join(), /not a field a developer sets/, JSON.stringify(extra));
      }
      assert.match(parseRegistration({ ...REG, name: undefined }).problems.join(), /name is required/);
      assert.match(parseRegistration({ ...REG, scope: ['cmc:x'] }).problems.join(), /app-account/);
      assert.match(parseRegistration({ ...REG, grantTypes: ['client_credentials'] }).problems.join(), /grantTypes/);
      assert.match(parseRegistration({ ...REG, jwksUri: 'https://k.example.com/jwks' }).problems.join(), /private_key_jwt only/);
      assert.match(parseRegistration({ ...REG, policyUri: 'http://p.example.com' }).problems.join(), /https/);
      // Applied over a row: the registration fields replaced, the others kept.
      const row = applyRegistration({ clientId: 'c', owner: { userId: 'u' }, regions: ['eu'], clientUri: 'https://old.example.com', name: 'Old' }, ok.registration);
      assert.deepEqual([row.clientId, row.owner, row.regions, row.clientUri, row.name], ['c', { userId: 'u' }, ['eu'], undefined, 'My app']);
    });

    it('[ODEVR2] terms and limits: checked, read at use; the public view holds the policy only', () => {
      assert.deepEqual(devConfig.describeDeveloperConfig(config({ 'oauth:developerTerms': { url: null, version: null } })).problems, []);
      const half = devConfig.describeDeveloperConfig(config({ 'oauth:developerTerms': { url: 'https://t.example.com', version: null } }));
      assert.match(half.problems.map((p) => p.message).join(), /go together/);
      const bad = devConfig.describeDeveloperConfig(config({ 'oauth:developerTerms': { url: 'http://t.example.com', version: 'v1' }, 'oauth:clientRegistration': { mode: 'delegated', limits: { appsPerAccount: 0, nope: 1 } } }));
      assert.deepEqual(bad.problems.map((p) => p.path.join('.')).sort(),
        ['oauth.clientRegistration.limits.appsPerAccount', 'oauth.clientRegistration.limits.nope', 'oauth.developerTerms.url']);
      assert.match(devConfig.describeDeveloperConfig(config()).warnings.join(), /developerTerms' is not set/);
      assert.deepEqual(devConfig.developerLimits(config({ 'oauth:clientRegistration': { mode: 'delegated', limits: { appsPerAccount: 3 } } })), { appsPerAccount: 3, creationsPerDay: 5 });
      assert.deepEqual(devConfig.developerView(config()), { developer: { registration: 'delegated', whoMayRegister: 'anyAccount' } });
      assert.deepEqual(devConfig.developerView({ get: () => undefined }), { developer: { registration: 'curated', whoMayRegister: 'validatedPublishers' } });
      assert.deepEqual(devConfig.developerTerms(config({ 'oauth:developerTerms': { url: 'https://t.example.com/v2', version: 'v2' } })), { url: 'https://t.example.com/v2', version: 'v2' });
    });

    it('[ODEVR3] the row rules: pending and testers on a developer\'s client only, well formed', () => {
      const base = { clientId: 'dev-a', kind: 'registry', origin: 'developer', owner: { userId: 'u' }, redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: ['read/a'], tokenEndpointAuthMethod: 'none', allowedAudiences: [AUD] };
      const pending = { digest: 'a'.repeat(43), submittedAt: 1, by: 'u', eventId: 'e1' };
      checkedClientRow({ ...base, pending, testers: ['tess-one'] }, 1);
      assert.throws(() => checkedClientRow({ ...base, origin: 'operator', owner: undefined, pending }, 1), /pending: only/);
      assert.throws(() => checkedClientRow({ ...base, pending: { ...pending, extra: 1 } }, 1), /pending must be/);
      checkedClientRow({ ...base, pending: { ...pending, eventModified: 1.5 } }, 1);
      assert.throws(() => checkedClientRow({ ...base, pending: { ...pending, eventModified: 'x' } }, 1), /pending must be/);
      assert.throws(() => checkedClientRow({ ...base, testers: ['a', 'a'] }, 1), /twice/);
      assert.throws(() => checkedClientRow({ ...base, testers: Array.from({ length: 51 }, (_, i) => 'u' + i) }, 1), /at most 50/);
      assert.throws(() => checkedClientRow({ ...base, origin: 'operator', owner: undefined, testers: ['a'] }, 1), /testers: only/);
    });

    it('[ODEVR4] a listed tester passes a testers policy on any core; another account does not', () => {
      const row = { kind: 'registry', origin: 'developer', owner: { userId: 'u-owner' }, testers: ['tess-one'] };
      const policy = { consent: 'testers', scopeTemplate: null, maxGrants: null };
      assert.equal(cv.testersRefusal(row, policy, 'u-owner'), null);
      assert.equal(cv.testersRefusal(row, policy, 'u-tess', 'tess-one'), null);
      assert.equal(cv.testersRefusal(row, policy, 'u-x', 'someone').reason, 'client-testers-only');
      assert.equal(cv.testersRefusal({ ...row, origin: 'operator' }, policy, 'u-tess', 'tess-one').reason, 'client-testers-only');
    });

    it('[ODEVR5] redirect URIs: web addresses only (https, plain http on a loopback host), the metadata-document rules', () => {
      for (const bad of ["javascript:fetch('https://evil.example/')//", 'data:text/html,x', 'file:///etc/passwd', '/relative/cb',
        'com.example.app:/cb', 'https://user:pw@app.example.com/cb', 'http://app.example.com/cb', 'https://app.example.com/cb#f',
        'vbscript:x', 'blob:https://app.example.com/x', 'https://app.example.com/' + 'a'.repeat(2048)]) {
        assert.match(parseRegistration({ ...REG, redirectUris: [bad] }).problems.join(), /redirectUris: /, bad);
      }
      assert.match(parseRegistration({ ...REG, redirectUris: [REDIRECT, REDIRECT] }).problems.join(), /listed twice/);
      assert.match(parseRegistration({ ...REG, redirectUris: [] }).problems.join(), /1 to 20 URIs/);
      assert.deepEqual(parseRegistration({ ...REG, redirectUris: [REDIRECT, 'http://127.0.0.1:8080/cb', 'http://localhost/cb'] }).problems, []);
    });

    it('[ODEVR6] the audiences offered to developers: checked at boot, empty by default (none), compared as written', () => {
      const delegated = (audiences) => config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount', audiences } });
      assert.deepEqual(devConfig.describeDeveloperConfig(delegated([AUD, 'https://{username}.pryv.test/'])).problems, []);
      const bad = devConfig.describeDeveloperConfig(delegated(['http://r.example.com', 'https://{username}x.pryv.test/', 3]));
      assert.equal(bad.problems.length, 3);
      assert.ok(bad.problems.every((p) => p.path.join('.') === 'oauth.clientRegistration.audiences'));
      assert.match(devConfig.describeDeveloperConfig(delegated([])).warnings.join(), /audiences' is empty/);
      assert.deepEqual(devConfig.developerAudiences({ get: () => undefined }), []);
      assert.deepEqual(devConfig.developerAudiences(delegated(['http://r.example.com'])), [], 'an invalid list offers none');
      assert.deepEqual(devConfig.audiencesOutsideBound(delegated([AUD]), [AUD, AUD + '/more']), [AUD + '/more']);
      assert.deepEqual(cv.describeClientRegistrationConfig({ mode: 'delegated', audiences: [AUD] }).problems, [], 'a known key');
    });
  });

  describe('[ODEVA] acts', function () {
    let platform, cfg, deps;
    const drafts = new Map();
    const readDraft = async (id) => drafts.get(id) ?? null;
    beforeEach(() => {
      platform = fakePlatform();
      cfg = config();
      deps = { platform, config: cfg };
      drafts.clear();
    });

    function draft (id, clientId, content, extra = {}) {
      drafts.set(id, { id, type: apps.DRAFT_EVENT_TYPE, streamIds: [apps.appStreamId(clientId)], content, modified: 1, ...extra });
      return id;
    }

    it('[ODEVA1] curated: every act is unavailable, nothing written', async () => {
      const curated = { platform, config: config({ 'oauth:clientRegistration': { mode: 'curated' } }) };
      for (const act of [
        () => apps.createApp(curated, OWNER, REG), () => apps.listApps(curated, OWNER), () => apps.getApp(curated, OWNER, 'x'),
        () => apps.submitApp(curated, OWNER, { clientId: 'x', draftModified: 1, draftEventId: 'd' }, readDraft), () => apps.withdrawApp(curated, OWNER, 'x'),
        () => apps.deleteApp(curated, OWNER, 'x'), () => apps.rotateAppSecret(curated, OWNER, 'x'), () => apps.setAppTesters(curated, OWNER, 'x', [], async () => true),
        () => pub.getPublisherOf(curated, OWNER), () => pub.requestPublisher(curated, OWNER, {}),
      ]) {
        await assert.rejects(act(), (e) => e.code === 'unavailable');
      }
      assert.equal(platform._kv.size, 0);
    });

    it('[ODEVA2] create: a registry client of origin developer, active, Non-Validated, its secret answered once and stored as a hash', async () => {
      const out = await apps.createApp(deps, DELEGATE, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
      assert.match(out.app.clientId, /^dev-[a-z0-9]+$/);
      assert.equal(typeof out.clientSecret, 'string');
      const row = await getClient(platform, out.app.clientId);
      assert.deepEqual([row.kind, row.origin, row.owner, row.status, row.registeredBy], ['registry', 'developer', { userId: 'u-owner' }, 'active', 'delegate:rel-carer-1']);
      assert.ok(row.clientSecretHash.startsWith('$2'), 'bcrypt hash');
      assert.ok(!JSON.stringify(out.app).includes(row.clientSecretHash), 'no hash in the view');
      assert.ok(!JSON.stringify(row).includes(out.clientSecret), 'no secret in the store');
      assert.equal(out.app.hasSecret, true);
      assert.deepEqual(out.app.validation, { level: 'nonValidated' });
      assert.equal(out.app.appStreamId, ':_cmc:apps:pryv-platform-portal:' + out.app.clientId);
      assert.deepEqual((await apps.listApps(deps, OWNER)).map((a) => a.clientId), [out.app.clientId]);
      assert.deepEqual(await apps.listApps(deps, OTHER), []);
      await assert.rejects(apps.getApp(deps, OTHER, out.app.clientId), (e) => e.code === 'unknown-client');
      // A scope the grammar refuses, a row the registration rules refuse.
      await assert.rejects(apps.createApp(deps, OWNER, { ...REG, scope: ['write/a'] }), (e) => e.code === 'invalid-registration' && /unknown token/.test(e.message));
      await assert.rejects(apps.createApp(deps, OWNER, { ...REG, allowedAudiences: undefined }), (e) => e.code === 'invalid-registration' && /audience/.test(e.message));
      assert.equal((await apps.listApps(deps, OWNER)).length, 1, 'a refused creation leaves no index entry');
    });

    it('[ODEVA3] create: validatedPublishers needs a validated publisher; regions from the publisher row; a suspended publisher is refused everywhere', async () => {
      const strict = { platform, config: config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'validatedPublishers', audiences: [AUD] } }) };
      await assert.rejects(apps.createApp(strict, OWNER, REG), (e) => e.code === 'publisher-not-validated');
      const req = await pub.requestPublisher(strict, OWNER, { displayName: 'Owner Co' });
      assert.deepEqual([req.publisher.status, req.publisher.displayName], ['pending', 'Owner Co']);
      await assert.rejects(apps.createApp(strict, OWNER, REG), (e) => e.code === 'publisher-not-validated');
      await cv.decidePublisher(platform, OWNER.userId, { status: 'validated', displayName: 'Owner Co', regions: ['eu', 'ch'], reason: 'ok', by: 'rev' });
      const out = await apps.createApp(strict, OWNER, REG);
      const row = await getClient(platform, out.app.clientId);
      assert.deepEqual(row.regions, ['eu', 'ch']);
      assert.equal(out.app.validation.level, 'publisherValidated');
      // A validated publisher's name is the reviewers'.
      await assert.rejects(pub.requestPublisher(strict, OWNER, { displayName: 'Other name' }), (e) => e.code === 'publisher-name-locked');
      assert.equal((await pub.requestPublisher(strict, OWNER, {})).publisher.status, 'validated', 'a request keeps validated');
      await cv.decidePublisher(platform, OWNER.userId, { status: 'suspended', reason: 'abuse', by: 'rev' });
      for (const act of [() => apps.createApp(deps, OWNER, REG), () => apps.submitApp(deps, OWNER, { clientId: out.app.clientId, draftModified: 1, draftEventId: 'd' }, readDraft),
        () => apps.setAppTesters(deps, OWNER, out.app.clientId, [], async () => true), () => pub.requestPublisher(deps, OWNER, {})]) {
        await assert.rejects(act(), (e) => e.code === 'publisher-suspended');
      }
      // What keeps working: reading, withdrawing, deleting.
      assert.equal((await apps.listApps(deps, OWNER)).length, 1);
      assert.equal((await apps.withdrawApp(deps, OWNER, out.app.clientId)).withdrawn, false);
      assert.equal((await pub.getPublisherOf(deps, OWNER)).publisher.status, 'suspended');
      assert.ok(!JSON.stringify(await pub.getPublisherOf(deps, OWNER)).includes('"rev"'), 'no reviewer id in the publisher view');
      await apps.deleteApp(deps, OWNER, out.app.clientId);
      assert.equal(await getClient(platform, out.app.clientId), null);
    });

    it('[ODEVA4] developer terms: create and submit refused until the current version is accepted; a new version asks again', async () => {
      const withTerms = (version) => ({ platform, config: config({ 'oauth:developerTerms': { url: 'https://terms.example.com/' + version, version } }) });
      await assert.rejects(apps.createApp(withTerms('v1'), OWNER, REG), (e) => e.code === 'developer-terms-not-accepted' && e.data.version === 'v1');
      await assert.rejects(pub.requestPublisher(withTerms('v1'), OWNER, { termsVersion: 'v0' }), (e) => e.code === 'developer-terms-version-mismatch');
      const req = await pub.requestPublisher(withTerms('v1'), OWNER, { termsVersion: 'v1' });
      assert.equal(req.agreement.version, 'v1');
      assert.equal(req.publisher.agreement.version, 'v1');
      const out = await apps.createApp(withTerms('v1'), OWNER, REG);
      draft('d1', out.app.clientId, { ...REG, name: 'Renamed' });
      await assert.rejects(apps.submitApp(withTerms('v2'), OWNER, { clientId: out.app.clientId, draftModified: 1, draftEventId: 'd1' }, readDraft), (e) => e.code === 'developer-terms-not-accepted');
      await pub.requestPublisher(withTerms('v2'), OWNER, { termsVersion: 'v2' });
      assert.equal((await apps.submitApp(withTerms('v2'), OWNER, { clientId: out.app.clientId, draftModified: 1, draftEventId: 'd1' }, readDraft)).applied, true);
      // A reviewer's later decision keeps the agreement.
      const read = await cv.readPublisher(platform, OWNER.userId);
      await cv.decidePublisher(platform, OWNER.userId, { status: 'validated', ifUpdatedAt: read.updatedAt, reason: 'ok', by: 'rev' });
      assert.equal((await cv.readPublisher(platform, OWNER.userId)).agreement.version, 'v2');
      // The same version accepted again: nothing written, no new acceptance to record.
      const again = await pub.requestPublisher(withTerms('v2'), OWNER, { termsVersion: 'v2' });
      assert.equal(again.agreement, null);
    });

    it('[ODEVA5] limits: apps held and creations a day, 429 past them, a refused creation counts nothing', async () => {
      const limited = (limits) => ({ platform, config: config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount', limits, audiences: [AUD] } }) });
      const two = limited({ appsPerAccount: 2, creationsPerDay: 10 });
      await apps.createApp(two, OWNER, REG);
      const second = await apps.createApp(two, OWNER, REG);
      await assert.rejects(apps.createApp(two, OWNER, REG), (e) => e.code === 'too-many-apps' && e.httpStatus === 429);
      assert.equal((await apps.listApps(two, OWNER)).length, 2);
      await apps.deleteApp(two, OWNER, second.app.clientId);
      await apps.createApp(two, OWNER, REG);
      const perDay = limited({ appsPerAccount: 20, creationsPerDay: 1 });
      await apps.createApp(perDay, OTHER, REG);
      await assert.rejects(apps.createApp(perDay, OTHER, REG), (e) => e.code === 'too-many-creations' && e.data.retryAfterSeconds > 0);
      assert.equal((await apps.listApps(perDay, OTHER)).length, 1);
      // A creation refused after the count gives it back.
      const counter = () => platform._counters.get(apps.PREFIX_CREATIONS + 'u-third')?.n ?? 0;
      const third = { userId: 'u-third', username: 'third-one' };
      await apps.createApp(two, third, REG);
      assert.equal(counter(), 1);
      const takenId = platform.setPlatformKvIfAbsent;
      platform.setPlatformKvIfAbsent = async () => false;
      await assert.rejects(apps.createApp(two, third, REG), /is taken/);
      platform.setPlatformKvIfAbsent = takenId;
      assert.equal(counter(), 1, 'the refused creation was given back');
      assert.equal((await apps.indexedClientIds(deps, 'u-third')).length, 1, 'its index entry removed');
    });

    it('[ODEVA14] an index entry left without a row (a creation or deletion that stopped) stops counting after a minute', async () => {
      const one = { platform, config: config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount', limits: { appsPerAccount: 1, creationsPerDay: 10 }, audiences: [AUD] } }) };
      await platform.setPlatformKv('oauth-dev-app/u-owner/dev-gone', JSON.stringify({ createdAt: Date.now() }));
      await assert.rejects(apps.createApp(one, OWNER, REG), (e) => e.code === 'too-many-apps', 'a young entry is a creation in progress');
      await platform.setPlatformKv('oauth-dev-app/u-owner/dev-gone', JSON.stringify({ createdAt: Date.now() - 120000 }));
      await apps.createApp(one, OWNER, REG);
      assert.equal(await platform.getPlatformKv('oauth-dev-app/u-owner/dev-gone'), null, 'the stale entry removed');
    });

    it('[ODEVA15] audiences: a registration or a draft names only the audiences the platform offers to developers; none offered, none registered', async () => {
      await assert.rejects(apps.createApp(deps, OWNER, { ...REG, allowedAudiences: [AUD, 'https://other.example.com/'] }),
        (e) => e.code === 'invalid-registration' && /other\.example\.com/.test(e.message));
      const none = { platform, config: config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount' } }) };
      await assert.rejects(apps.createApp(none, OWNER, REG), (e) => e.code === 'invalid-registration' && /audiences/.test(e.message));
      const out = await apps.createApp(deps, OWNER, REG);
      draft('d1', out.app.clientId, { ...REG, allowedAudiences: ['https://other.example.com/'] });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: out.app.clientId, draftModified: 1, draftEventId: 'd1' }, readDraft), (e) => e.code === 'invalid-draft');
      assert.deepEqual((await getClient(platform, out.app.clientId)).allowedAudiences, [AUD]);
    });

    it('[ODEVA16] submit applies what the submitter read: a draft changed since is refused; a redirect URI that is not a web address is refused', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      const before = await getClient(platform, id);
      // The owner read the draft at modified 1; a team member then updates it.
      draft('d1', id, { ...REG, redirectUris: [REDIRECT, 'https://member-controlled.example/cb'] }, { modified: 2 });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft),
        (e) => e.code === 'draft-changed' && e.httpStatus === 409 && e.data.modified === 2);
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftEventId: 'd1' }, readDraft), (e) => e.code === 'invalid-parameters');
      assert.deepEqual(await getClient(platform, id), before, 'the row untouched');
      for (const uri of ['javascript:alert(1)//', 'data:text/html,x', 'file:///x', 'cb']) {
        draft('d2', id, { ...REG, redirectUris: [uri] });
        await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd2' }, readDraft), (e) => e.code === 'invalid-draft', uri);
        await assert.rejects(apps.createApp(deps, OWNER, { ...REG, redirectUris: [uri] }), (e) => e.code === 'invalid-registration', uri);
      }
      assert.deepEqual(await getClient(platform, id), before, 'the row untouched');
    });

    it('[ODEVA17] an applied submit leaves a trail entry (who, the vetted fields changed); the developer\'s entries never push the reviewers\' out', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      await setClientStatus(platform, id, { status: 'suspended', by: 'rev' });
      await setClientStatus(platform, id, { status: 'active', by: 'rev' });
      draft('d1', id, { ...REG, redirectUris: [REDIRECT, 'https://app.example.com/cb2'] });
      await apps.submitApp(deps, DELEGATE, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft);
      const entry = (await getClient(platform, id)).statusLog.at(-1);
      assert.deepEqual([entry.reason, entry.by, entry.from, entry.to, entry.fields], ['developer-submit', 'delegate:rel-carer-1', 'active', 'active', ['redirectUris']]);
      assert.deepEqual((await apps.getApp(deps, OWNER, id)).statusLog.at(-1).fields, ['redirectUris'], 'the owner sees it');
      for (let i = 0; i < 15; i++) {
        draft('d' + (i + 2), id, { ...REG, name: 'Name ' + i });
        await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd' + (i + 2), requestReview: false }, readDraft);
      }
      const log = (await getClient(platform, id)).statusLog;
      assert.equal(log.filter((e) => e.reason === 'developer-submit').length, apps.MAX_SUBMIT_LOG_ENTRIES);
      assert.deepEqual(log.filter((e) => e.reason !== 'developer-submit').map((e) => e.reason), ['suspend', 'resume'], 'the reviewers\' entries kept');
    });

    it('[ODEVA18] publisher requests: one that changes nothing writes nothing; at most 10 a day; they never push the reviewers\' decisions out', async () => {
      await pub.requestPublisher(deps, OWNER, { displayName: 'Owner Co' });
      await cv.decidePublisher(platform, OWNER.userId, { status: 'none', reason: 'incomplete', by: 'rev' });
      const raw = await platform.getPlatformKv('dev-publisher/' + OWNER.userId);
      await pub.requestPublisher(deps, OWNER, { displayName: 'Owner Co' });
      const raw2 = await platform.getPlatformKv('dev-publisher/' + OWNER.userId);
      assert.notEqual(raw2, raw, 'none to pending is a change');
      for (let i = 0; i < 5; i++) await pub.requestPublisher(deps, OWNER, { displayName: 'Owner Co' });
      assert.equal(await platform.getPlatformKv('dev-publisher/' + OWNER.userId), raw2, 'the same request again writes nothing');
      for (let i = 0; i < 8; i++) await pub.requestPublisher(deps, OWNER, { displayName: 'Name ' + i });
      await assert.rejects(pub.requestPublisher(deps, OWNER, { displayName: 'One more' }), (e) => e.code === 'too-many-requests' && e.httpStatus === 429);
      const log = (await cv.readPublisher(platform, OWNER.userId)).statusLog;
      assert.ok(log.some((e) => e.reason === 'incomplete'), 'the reviewer\'s decision kept');
      // Many requests over time: at most MAX_REQUEST_LOG_ENTRIES of them stay, beside the decisions.
      let logged = log;
      for (let i = 0; i < 60; i++) logged = cv.appendPublisherLog(logged, { at: i, by: 'u', from: 'pending', to: 'pending', reason: 'request' });
      assert.equal(logged.filter((e) => e.reason === 'request').length, cv.MAX_REQUEST_LOG_ENTRIES);
      assert.ok(logged.some((e) => e.reason === 'incomplete'));
    });

    it('[ODEVA19] validating a publisher names what the reviewer saw: the name, or the row as read', async () => {
      await pub.requestPublisher(deps, OWNER, { displayName: 'Acme Tools' });
      const seen = await cv.readPublisher(platform, OWNER.userId);
      // The account changes the name after the reviewer read the row.
      await pub.requestPublisher({ ...deps, now: () => seen.updatedAt + 1000 }, OWNER, { displayName: 'City Hospital' });
      await assert.rejects(cv.decidePublisher(platform, OWNER.userId, { status: 'validated', reason: 'ok', by: 'rev' }), (e) => e.code === 'invalid');
      await assert.rejects(cv.decidePublisher(platform, OWNER.userId, { status: 'validated', ifUpdatedAt: seen.updatedAt, reason: 'ok', by: 'rev' }), (e) => e.code === 'changed');
      assert.equal((await cv.readPublisher(platform, OWNER.userId)).status, 'pending', 'nothing written');
      const d = await cv.decidePublisher(platform, OWNER.userId, { status: 'validated', displayName: 'Acme Tools', reason: 'ok', by: 'rev' });
      assert.deepEqual([d.row.status, d.row.displayName], ['validated', 'Acme Tools']);
      // A validated row decided again needs neither; nor a suspended one (the account cannot write it).
      await cv.decidePublisher(platform, OWNER.userId, { status: 'validated', regions: ['eu'], reason: 'regions', by: 'rev' });
      await cv.decidePublisher(platform, OWNER.userId, { status: 'suspended', reason: 'complaints', by: 'rev' });
      const back = await cv.decidePublisher(platform, OWNER.userId, { status: 'validated', reason: 'answered', by: 'rev' });
      assert.deepEqual([back.row.status, back.row.displayName], ['validated', 'Acme Tools']);
    });

    it('[ODEVA20] rotations: at most 10 a day per client', async () => {
      const out = await apps.createApp(deps, OWNER, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
      for (let i = 0; i < apps.MAX_ROTATIONS_PER_DAY; i++) await apps.rotateAppSecret(deps, OWNER, out.app.clientId);
      const hash = (await getClient(platform, out.app.clientId)).clientSecretHash;
      await assert.rejects(apps.rotateAppSecret(deps, OWNER, out.app.clientId), (e) => e.code === 'too-many-rotations' && e.data.retryAfterSeconds > 0);
      assert.equal((await getClient(platform, out.app.clientId)).clientSecretHash, hash);
    });

    it('[ODEVA21] account deletion: a client is removed even when its suspension or its purge fails; a rename moves the name in tester lists', async () => {
      const mine = await apps.createApp(deps, OWNER, REG);
      const report = await deleteDeveloperAccount(platform, { id: OWNER.userId, username: OWNER.username }, async () => { throw new Error('purge down'); });
      assert.equal(await getClient(platform, mine.app.clientId), null, 'removed anyway');
      assert.ok(await storage.getRevokedAt(platform, mine.app.clientId) != null);
      assert.deepEqual(report.clients, [mine.app.clientId]);
      assert.match(report.failed[0].error, /purge: purge down/);
      const theirs = await apps.createApp(deps, OTHER, REG);
      await apps.setAppTesters(deps, OTHER, theirs.app.clientId, ['Tess-One', 'tess-two'], async () => true);
      assert.deepEqual((await getClient(platform, theirs.app.clientId)).testers, ['tess-one', 'tess-two'], 'lower case');
      assert.equal(await renameTesterEverywhere(platform, 'tess-one', 'tess-new'), 1);
      assert.deepEqual((await getClient(platform, theirs.app.clientId)).testers, ['tess-two', 'tess-new']);
    });

    it('[ODEVA6] submit on a client without a standing review: applied at once (status kept), pending set; requestReview false applies only', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      draft('d1', id, { ...REG, redirectUris: [REDIRECT, 'https://app.example.com/cb2'] });
      const s = await apps.submitApp(deps, DELEGATE, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft);
      assert.deepEqual([s.applied, s.pending], [true, true]);
      const row = await getClient(platform, id);
      assert.deepEqual(row.redirectUris, [REDIRECT, 'https://app.example.com/cb2']);
      assert.equal(row.status, 'active', 'no review hold');
      // A delegate is named by its relationship id, never by a username (the row is replicated).
      assert.deepEqual([row.pending.digest, row.pending.eventId, row.pending.by], [cv.validationDigest(row), 'd1', 'delegate:rel-carer-1']);
      assert.equal(row.pending.eventModified, 1, 'the event version submitted (its `modified`)');
      assert.ok(!JSON.stringify(row).includes('carer@') && !JSON.stringify(row).includes('"carer"'), 'no delegate username on the row');
      assert.equal(apps.actorTag({ ...DELEGATE, delegate: { username: 'carer' } }), 'delegate', 'a marker without its id names no one');
      draft('d2', id, { ...REG, name: 'Quiet change' });
      const quiet = await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd2', requestReview: false }, readDraft);
      assert.deepEqual([quiet.applied, quiet.pending], [true, false]);
      const after = await getClient(platform, id);
      assert.equal(after.name, 'Quiet change');
      assert.equal(after.pending, undefined);
      // Never from a draft: regions, the credential, another stream, another type.
      draft('d3', id, { ...REG, regions: ['eu'] });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd3' }, readDraft), (e) => e.code === 'invalid-draft');
      draft('d4', id, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd4' }, readDraft), (e) => e.code === 'invalid-draft' && /client_secret_basic/.test(e.message));
      drafts.set('d5', { id: 'd5', type: apps.DRAFT_EVENT_TYPE, streamIds: [apps.appStreamId(id) + ':other'], content: REG });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd5' }, readDraft), (e) => e.code === 'unknown-draft');
      draft('d6', id, REG, { type: 'note/txt' });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd6' }, readDraft), (e) => e.code === 'invalid-draft');
      draft('d7', id, REG, { trashed: true });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd7' }, readDraft), (e) => e.code === 'unknown-draft');
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'missing' }, readDraft), (e) => e.code === 'unknown-draft');
      await assert.rejects(apps.submitApp(deps, OTHER, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft), (e) => e.code === 'unknown-client');
      assert.deepEqual(await getClient(platform, id), after, 'refused submits wrote nothing');
    });

    it('[ODEVA7] submit on an App Validated client: pending only, the live row untouched; a change outside the review applies at once; withdraw clears pending', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      await approveClient(platform, id, { digest: cv.validationDigest(await getClient(platform, id)), by: 'rev' });
      const validated = await getClient(platform, id);
      assert.equal(cv.reviewStands(validated), true);
      draft('d1', id, { ...REG, redirectUris: ['https://evil.example.com/cb'] });
      await assert.rejects(apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd1', requestReview: false }, readDraft), (e) => e.code === 'not-applicable');
      const s = await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft);
      assert.deepEqual([s.applied, s.pending], [false, true]);
      const held = await getClient(platform, id);
      assert.deepEqual(held.redirectUris, [REDIRECT], 'live users never see the unreviewed change');
      assert.equal(cv.reviewStands(held), true);
      assert.equal(held.pending.digest, cv.validationDigest(applyRegistration(held, parseRegistration({ ...REG, redirectUris: ['https://evil.example.com/cb'] }).registration)));
      // A second submit replaces pending.
      draft('d2', id, { ...REG, redirectUris: ['https://second.example.com/cb'] });
      await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd2' }, readDraft);
      assert.equal((await getClient(platform, id)).pending.eventId, 'd2');
      // Contacts are outside the review: applied, the badge kept.
      draft('d3', id, { ...REG, contacts: ['dev@example.com'] });
      const quiet = await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd3' }, readDraft);
      assert.equal(quiet.applied, true);
      assert.equal(quiet.app.validation.level, 'appValidated');
      assert.deepEqual((await getClient(platform, id)).contacts, ['dev@example.com']);
      const w = await apps.withdrawApp(deps, OWNER, id);
      assert.equal(w.withdrawn, true);
      const after = await getClient(platform, id);
      assert.equal(after.pending, undefined);
      assert.equal(cv.reviewStands(after), true, 'nothing rolled back');
      assert.equal((await apps.withdrawApp(deps, OWNER, id)).withdrawn, false);
    });

    it('[ODEVA8] submit on a suspended or held client: pending only', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      await setClientStatus(platform, id, { status: 'suspended', by: 'rev' });
      draft('d1', id, { ...REG, name: 'While suspended' });
      const s = await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft);
      assert.deepEqual([s.applied, s.pending], [false, true]);
      assert.equal((await getClient(platform, id)).name, 'My app');
    });

    it('[ODEVA9] rotate the secret: answered once, the previous one kept for the window asked; a client without secret refused', async () => {
      const out = await apps.createApp(deps, OWNER, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
      const before = await getClient(platform, out.app.clientId);
      const r = await apps.rotateAppSecret(deps, OWNER, out.app.clientId, 3600);
      const row = await getClient(platform, out.app.clientId);
      assert.notEqual(r.clientSecret, out.clientSecret);
      assert.equal(row.previousSecretHash, before.clientSecretHash);
      assert.ok(row.previousSecretExpiresAt > Date.now());
      assert.equal(r.app.previousSecretExpiresAt, row.previousSecretExpiresAt);
      await apps.rotateAppSecret(deps, OWNER, out.app.clientId);
      assert.equal((await getClient(platform, out.app.clientId)).previousSecretHash, undefined);
      await assert.rejects(apps.rotateAppSecret(deps, OWNER, out.app.clientId, 31 * 24 * 3600), (e) => e.code === 'invalid-parameters');
      const pub2 = await apps.createApp(deps, OWNER, REG);
      await assert.rejects(apps.rotateAppSecret(deps, OWNER, pub2.app.clientId), (e) => e.code === 'not-applicable');
    });

    it('[ODEVA10] testers: replace-all, existing usernames only, the owner dropped, outside the review digest', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      const known = new Set(['tess-one', 'tess-two']);
      const exists = async (u) => known.has(u);
      const digest = cv.validationDigest(await getClient(platform, id));
      await assert.rejects(apps.setAppTesters(deps, OWNER, id, ['tess-one', 'ghost'], exists), (e) => e.code === 'unknown-testers' && e.data.usernames[0] === 'ghost');
      await assert.rejects(apps.setAppTesters(deps, OWNER, id, Array.from({ length: 51 }, (_, i) => 't' + i), async () => true), (e) => e.code === 'invalid-parameters');
      const s = await apps.setAppTesters(deps, OWNER, id, ['tess-one', 'tess-one', 'owner-one', 'tess-two'], exists);
      assert.deepEqual(s.app.testers, ['tess-one', 'tess-two']);
      assert.equal(cv.validationDigest(await getClient(platform, id)), digest);
      await apps.setAppTesters(deps, OWNER, id, [], exists);
      assert.equal((await getClient(platform, id)).testers, undefined);
    });

    it('[ODEVA11] delete: row gone with a revoke tombstone, its index entry and counted grants released', async () => {
      const out = await apps.createApp(deps, OWNER, REG);
      const id = out.app.clientId;
      await cv.recordLevelGrant(platform, id, 'u-x');
      await apps.deleteApp(deps, OWNER, id);
      assert.equal(await getClient(platform, id), null);
      assert.ok(await storage.getRevokedAt(platform, id) != null);
      assert.equal(await cv.countLevelGrants(platform, id), 0);
      assert.deepEqual(await apps.listApps(deps, OWNER), []);
      await assert.rejects(apps.deleteApp(deps, OWNER, id), (e) => e.code === 'unknown-client');
    });

    it('[ODEVA12] an operator\'s client or another account\'s is out of reach', async () => {
      await persistClient(platform, { clientId: 'op-app', kind: 'registry', redirectUris: [REDIRECT], grantTypes: ['authorization_code'], scope: ['read/a'], tokenEndpointAuthMethod: 'none', allowedAudiences: [AUD] });
      await platform.setPlatformKv('oauth-dev-app/u-owner/op-app', '{}');
      assert.deepEqual(await apps.listApps(deps, OWNER), [], 'an index entry naming a row not its own is skipped');
      for (const act of [() => apps.getApp(deps, OWNER, 'op-app'), () => apps.deleteApp(deps, OWNER, 'op-app'), () => apps.withdrawApp(deps, OWNER, 'op-app')]) {
        await assert.rejects(act(), (e) => e.code === 'unknown-client');
      }
      assert.ok(await getClient(platform, 'op-app') != null);
    });

    it('[ODEVA13] account deletion: its clients suspended, grants purged, removed; its publisher row removed; its name out of every tester list', async () => {
      const mine = await apps.createApp(deps, OWNER, REG);
      const theirs = await apps.createApp(deps, OTHER, REG);
      await apps.setAppTesters(deps, OTHER, theirs.app.clientId, ['owner-one', 'tess-one'], async () => true);
      await pub.requestPublisher(deps, OWNER, {});
      const purged = [];
      const report = await deleteDeveloperAccount(platform, { id: OWNER.userId, username: OWNER.username }, async (cid) => {
        purged.push([cid, (await getClient(platform, cid)).status]);
      });
      assert.deepEqual(purged, [[mine.app.clientId, 'suspended']], 'suspended before the purge');
      assert.deepEqual(report.clients, [mine.app.clientId]);
      assert.equal(await getClient(platform, mine.app.clientId), null);
      assert.ok(await storage.getRevokedAt(platform, mine.app.clientId) != null);
      assert.equal(await cv.readPublisher(platform, OWNER.userId), null);
      assert.deepEqual((await getClient(platform, theirs.app.clientId)).testers, ['tess-one']);
      assert.equal(report.testersCleared, 1);
      assert.equal(await removeTesterEverywhere(platform, 'nobody'), 0);
    });

    it('[ODEVA22] the publisher answer lists the audiences an application may name, as written; an empty, absent or invalid list answers none', async () => {
      const PER_USER = 'https://{username}.pryv.test/';
      const withAudiences = (audiences) => ({ platform, config: config({ 'oauth:clientRegistration': { mode: 'delegated', whoMayRegister: 'anyAccount', audiences } }) });
      assert.deepEqual((await pub.getPublisherOf(withAudiences([AUD, PER_USER]), OWNER)).audiences, [AUD, PER_USER]);
      assert.deepEqual((await pub.requestPublisher(withAudiences([AUD, PER_USER]), OWNER, {})).audiences, [AUD, PER_USER]);
      assert.deepEqual((await pub.getPublisherOf(withAudiences([]), OWNER)).audiences, []);
      assert.deepEqual((await pub.getPublisherOf(withAudiences(undefined), OWNER)).audiences, []);
      assert.deepEqual((await pub.getPublisherOf(withAudiences([AUD, 'http://r.example.com']), OWNER)).audiences, [], 'an invalid list offers none');
      // What it lists is what a registration may name: an entry passes, anything else is refused.
      const listed = withAudiences((await pub.getPublisherOf(withAudiences([PER_USER]), OWNER)).audiences);
      assert.equal((await apps.createApp(listed, OWNER, { ...REG, allowedAudiences: [PER_USER] })).app.status, 'active');
      await assert.rejects(apps.createApp(listed, OWNER, REG), (e) => e.code === 'invalid-registration');
      // The answer is a copy: changing it changes nothing of the settings.
      const answered = await pub.getPublisherOf(deps, OWNER);
      answered.audiences.push('https://other.example.com/');
      assert.deepEqual((await pub.getPublisherOf(deps, OWNER)).audiences, [AUD]);
    });
  });
});
