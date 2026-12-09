/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCS] the services settings the platform store may hold (the mail switches,
 * templates and sender, Let's Encrypt, the OAuth lifetimes, developer space
 * and client metadata documents, cross-account messaging, delegation, shared
 * secrets, the setup): who may write each key and when it applies, the
 * values the schemas take, the checks of the areas at a write and at each
 * load, what each reader of the core gives once a row is loaded, and the keys
 * that stay in the files.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const pc = require('business/src/platformConfig/index.ts');
const { SCHEMA, NOT_IN_STORE } = pc;
const { MAIL_SWITCH_KINDS, MAIL_TEMPLATE_KEYS } = require('business/src/platformConfig/schema.ts');
const mailCapability = require('business/src/emails/mailCapability.ts');
const sensitiveTemplates = require('business/src/emails/sensitiveTemplates.ts');
const { acmeSettings, createAcmeSwitch } = require('business/src/acme/acmeSwitch.ts');
const { offeredCapabilities } = require('business/src/admin/capabilities.ts');
const { describeAdminConfig } = require('business/src/admin/config.ts');
const { platformLifetimes } = require('oauth2/src/clientLifetimes.ts');
const { idTokenTTL, MAX_ID_TOKEN_TTL } = require('oauth2/src/responseHooks.ts');
const developer = require('oauth2/src/developer/config.ts');
const { clientMetadataSettings, describeClientMetadataConfig } = require('oauth2/src/clientMetadataConfig.ts');
const { memberMintLimitsFromConfig } = require('cmc/src/memberMintRegistry.ts');
const { memberAccessOptionsFromConfig } = require('cmc/src/handleMemberAccess.ts');
const { describeCmcConfig } = require('business/src/outbound/peerFetch.ts');
const { delegationLimits } = require('api-server/src/methods/helpers/delegationInvites.ts');

const BY = Object.freeze({ kind: 'cli', coreId: 'other-core' });
const ROOT = path.resolve(require.resolve('business/package.json'), '../../..');
const DEFAULTS = yaml.load(fs.readFileSync(path.join(ROOT, 'config/default-config.yml'), 'utf8'));
const AT_REST_KEY = Buffer.alloc(32, 7).toString('base64');

function memoryKv () {
  const rows = new Map();
  return {
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async deletePlatformKv (k) { rows.delete(k); },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

/** A configuration as boiler gives it: the store scope over the files, objects merged, lists replaced. */
function fakeConfig (local) {
  let store = {};
  const at = (tree, p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
  const merge = (low, high) => {
    if (high === undefined) return low;
    if (high == null || typeof high !== 'object' || Array.isArray(high) || low == null || typeof low !== 'object' || Array.isArray(low)) return high;
    const out = { ...low };
    for (const [k, v] of Object.entries(high)) out[k] = merge(low[k], v);
    return out;
  };
  return {
    get: (p) => merge(structuredClone(at(local, p)), structuredClone(at(store, p))),
    getLocal: (p) => at(local, p),
    replaceScopeConfig: (_scope, tree) => { store = tree; }
  };
}

const row = (key, value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

async function load (local, rows, db = memoryKv(), config = fakeConfig(local)) {
  for (const [key, value] of Object.entries(rows)) await db.setPlatformKv(pc.ROW_PREFIX + key, row(key, value));
  const { keys } = await pc.loadScope(config, db, 'core-pcs');
  return { config, db, keys, notApplied: await pc.notAppliedRows(config, db) };
}

/** The shipped defaults with `extra` merged over them (this core's files). */
function files (extra = {}) {
  const out = structuredClone(DEFAULTS);
  const put = (node, ext) => {
    for (const [k, v] of Object.entries(ext)) {
      if (v != null && typeof v === 'object' && !Array.isArray(v) && node[k] != null && typeof node[k] === 'object') put(node[k], v);
      else node[k] = v;
    }
  };
  put(out, extra);
  return out;
}

const PAGES = { auth: { passwordResetPageURL: 'https://auth.example.com/reset', emailVerificationPageURL: 'https://auth.example.com/verify' } };

// key: [appliesAt, flags (stepUp, ownerOnly), capability]
const L = 'live';
const R = 'restart';
const OWNER = ['stepUp', 'ownerOnly'];
const STEP = ['stepUp'];
const KEYS = {
  'services.email.enabled': [L, STEP],
  ...Object.fromEntries(MAIL_SWITCH_KINDS.map((k) => ['services.email.' + mailCapability.mailSwitchKey(k), [L, STEP]])),
  'services.email.maxPerHour': [L, STEP],
  ...Object.fromEntries(MAIL_TEMPLATE_KEYS.map((k) => ['services.email.' + k, [L, OWNER]])),
  'services.email.templateLinkHosts': [L, OWNER],
  'services.email.from.name': [R, OWNER],
  'services.email.from.address': [R, OWNER],
  'letsEncrypt.enabled': [L, OWNER],
  'letsEncrypt.email': [L, STEP],
  'letsEncrypt.renewBeforeDays': [L, STEP],
  'letsEncrypt.staging': [L, OWNER],
  'oauth.accessTokenTTL': [L, OWNER, 'oauthClients'],
  'oauth.refreshTokenTTL': [L, OWNER, 'oauthClients'],
  'oauth.refreshReuseGraceSeconds': [L, STEP, 'oauthClients'],
  'oauth.refreshRetireGraceSeconds': [L, STEP, 'oauthClients'],
  'oauth.idTokenTTL': [L, STEP, 'oauthClients'],
  'oauth.developerTerms': [L, STEP, 'oauthClients'],
  'oauth.clientRegistration.limits.appsPerAccount': [L, STEP, 'oauthClients'],
  'oauth.clientRegistration.limits.creationsPerDay': [L, STEP, 'oauthClients'],
  'oauth.clientRegistration.audiences': [L, OWNER, 'oauthClients'],
  ...Object.fromEntries(['mode', 'allowedHosts', 'deniedHosts', 'cacheSeconds', 'staleGraceSeconds', 'negativeCacheSeconds', 'fetchTimeoutMs',
    'maxDocumentBytes', 'fetchesPerMinute', 'newClientsPerMinute', 'unconsentedRowSeconds', 'authMethods', 'client.launchTypes',
    'client.subjectType', 'client.maxEntries', 'client.offlineAccessAllowed', 'client.accessTokenTTL', 'client.refreshTokenTTL',
    'client.refreshTokenAbsoluteTTL', 'client.regions'].map((k) => ['oauth.clientMetadataDocuments.' + k, [L, OWNER, 'oauthClients']])),
  'cmc.trustedPeers': [L, OWNER],
  'cmc.allowedPeerHosts': [L, OWNER],
  'cmc.memberAccess.ratePerMinute': [L, []],
  'cmc.memberAccess.mintBurst': [L, []],
  'cmc.memberAccess.askRatePerMinute': [L, []],
  'cmc.memberAccess.askBurst': [L, []],
  'cmc.memberAccess.chatRatePerMinute': [L, []],
  'cmc.memberAccess.chatBurst': [L, []],
  'cmc.memberAccess.defaultTtl': [R, []],
  'cmc.memberAccess.minTtl': [R, []],
  'cmc.memberAccess.maxTtl': [R, STEP],
  'cmc.memberAccess.allowNameOnly': [R, STEP],
  'delegation.maxPendingInvitesReceived': [L, []],
  'delegation.maxPendingInvitesSent': [L, []],
  'delegation.accountCreation.followRegistrationPolicy': [L, OWNER],
  'delegation.accountCreation.maxPerDay': [L, STEP],
  'sharedSecrets.enabled': [L, OWNER],
  'sharedSecrets.maxSizeBytes': [L, []],
  'sharedSecrets.maxTtl': [L, STEP],
  'setup.codeTtlHours': [L, OWNER],
  'setup.registrationWhilePending': [L, OWNER]
};
const FAMILIES = /^(services\.email|letsEncrypt|sharedSecrets|delegation|cmc|setup)\.|^oauth\.(accessTokenTTL|refreshTokenTTL|refreshReuseGraceSeconds|refreshRetireGraceSeconds|idTokenTTL|developerTerms|clientRegistration\.limits\.|clientRegistration\.audiences|clientMetadataDocuments\.)/;

// Never in the store: secrets, per-core settings, what is read before the
// store or once elsewhere, and what a row could make unsafe.
const NEVER = [
  'services.email.method', 'services.email.mergeLanguage', 'services.email.defaultLang', 'services.email.url', 'services.email.key',
  'services.email.smtp.host', 'services.email.smtp.port', 'services.email.smtp.auth.user', 'services.email.smtp.auth.pass',
  'services.email.templatesRootDir',
  'letsEncrypt.atRestKey', 'letsEncrypt.certRenewer', 'letsEncrypt.tlsDir', 'letsEncrypt.onRotateScript', 'letsEncrypt.directoryUrl',
  'oauth.issuer', 'oauth.perUserIssuer', 'oauth.refreshTokenAbsoluteTTL', 'oauth.dpop.clockSkewSeconds', 'oauth.dpop.keyRevokeCheckSeconds',
  'oauth.clientRevokeCheckSeconds', 'oauth.extensionHookTimeoutMs', 'oauth.audienceBoundSessions', 'oauth.grantTypesSupported',
  'oauth.audAllowList', 'oauth.requireAppAccountMfa', 'oauth.stateKey', 'oauth.signingKeys', 'oauth.extensionOptions',
  'oauth.clientMetadataDocuments.client.scope', 'oauth.clientMetadataDocuments.client.allowedAudiences',
  'cmc.allowedPrivateHosts', 'cmc.retryLoop.enabled', 'cmc.retryLoop.startScheduler', 'cmc.retryLoop.intervalMs', 'cmc.retryLoop.perUserLimit',
  'cmc.memberAccess.maxInFlightPerMembership', 'cmc.memberAccess.sweepIntervalMs',
  'delegation.active', 'setup.codeHash', 'setup.printCode'
];

describe('[PCS] services settings in the platform store', function () {
  it('[PCS1] the keys: when each applies, who may write it, its capability; none is sensitive; the mail switches and templates are the mail area\'s', () => {
    const inSchema = Object.keys(SCHEMA).filter((k) => FAMILIES.test(k)).sort();
    assert.deepEqual(inSchema, Object.keys(KEYS).sort());
    for (const [key, [appliesAt, flags, capability = 'config']] of Object.entries(KEYS)) {
      const def = SCHEMA[key];
      assert.equal(def.appliesAt, appliesAt, key);
      assert.equal(def.sensitive, false, key + ': the value stays shown');
      assert.deepEqual(['stepUp', 'ownerOnly'].filter((f) => def[f] === true), flags, key);
      assert.equal(def.capability, capability, key);
    }
    assert.deepEqual([...MAIL_SWITCH_KINDS].sort(), Object.keys(mailCapability.MAIL_KINDS).sort(), 'one switch per mail class');
    const shippedTemplates = Object.keys(DEFAULTS.services.email).filter((k) => k.endsWith('Template')).sort();
    assert.deepEqual([...MAIL_TEMPLATE_KEYS].sort(), shippedTemplates, 'every template name of the files');
    // The templates that carry a one-time secret are among them (the owner gate covers every name).
    for (const key of MAIL_TEMPLATE_KEYS) assert.ok(SCHEMA['services.email.' + key].ownerOnly, key);
  });

  it('[PCS2] the values the schemas take and refuse, inside what the areas accept', () => {
    const ok = (key, value) => pc.valueErrors(key, value) == null;
    for (const key of Object.keys(KEYS)) assert.ok(!ok(key, null), key + ' refuses null');
    // Template names: no dot nor slash (a path segment of the mail-service URL).
    assert.ok(ok('services.email.resetPasswordTemplate', 'reset-password_v2'));
    for (const bad of ['../x', 'a.b', 'a/b', '', '-a', 'a b']) assert.ok(!ok('services.email.resetPasswordTemplate', bad), bad);
    assert.ok(!ok('services.email.maxPerHour', 0), 'a row cannot turn the breaker off');
    assert.ok(ok('services.email.from.address', 'noreply@example.com'));
    for (const bad of ['noreply', 'a b@example.com', 'x@y@z', '<x@y>']) assert.ok(!ok('services.email.from.address', bad), bad);
    assert.ok(!ok('services.email.from.name', 'Pryv <x@y>'));
    assert.ok(ok('services.email.templateLinkHosts', ['cdn.example.com', '*.example.com']));
    assert.ok(!ok('services.email.templateLinkHosts', ['https://cdn.example.com']));
    assert.ok(ok('letsEncrypt.renewBeforeDays', 60) && !ok('letsEncrypt.renewBeforeDays', 61) && !ok('letsEncrypt.renewBeforeDays', 0));
    assert.ok(ok('letsEncrypt.email', 'ops@example.com') && !ok('letsEncrypt.email', 'REPLACE ME'));
    // OAuth: the bounds of the readers.
    assert.ok(ok('oauth.idTokenTTL', MAX_ID_TOKEN_TTL) && !ok('oauth.idTokenTTL', MAX_ID_TOKEN_TTL + 1));
    assert.ok(ok('oauth.clientRegistration.limits.appsPerAccount', developer.MAX_LIMIT) && !ok('oauth.clientRegistration.limits.appsPerAccount', developer.MAX_LIMIT + 1));
    assert.ok(ok('oauth.developerTerms', { url: 'https://example.com/terms', version: '2026-12' }));
    for (const bad of [{ url: 'https://example.com/terms' }, { url: 'http://example.com/terms', version: '1' }, { url: 'https://example.com/terms', version: '1', x: 1 }]) {
      assert.ok(!ok('oauth.developerTerms', bad), JSON.stringify(bad));
    }
    // Every bound of a metadata documents number is one the area accepts, and one past it is refused by the schema.
    for (const [key, def] of Object.entries(SCHEMA).filter(([k, d]) => k.startsWith('oauth.clientMetadataDocuments.') && d.schema.type === 'integer')) {
      const leaf = key.slice('oauth.clientMetadataDocuments.'.length).split('.');
      for (const value of [def.schema.minimum, def.schema.maximum]) {
        const block = structuredClone(DEFAULTS.oauth.clientMetadataDocuments);
        // newClientsPerMinute may not exceed fetchesPerMinute: each bound against the other's widest.
        Object.assign(block, { mode: 'allowList', allowedHosts: ['apps.example.com'], fetchesPerMinute: 100000, newClientsPerMinute: 1 });
        Object.assign(block.client, { scope: 'openid', allowedAudiences: ['https://api.example.com/'] });
        let node = block;
        for (const seg of leaf.slice(0, -1)) node = node[seg];
        node[leaf[leaf.length - 1]] = value;
        assert.deepEqual(describeClientMetadataConfig(block).problems, [], key + ' = ' + value);
      }
      assert.ok(!ok(key, def.schema.maximum + 1) && !ok(key, def.schema.minimum - 1), key);
    }
    // Delegation: the start check's cap; setup: the administration configuration's.
    assert.ok(ok('delegation.maxPendingInvitesSent', 500) && !ok('delegation.maxPendingInvitesSent', 501) && !ok('delegation.maxPendingInvitesSent', 0));
    const setup = (h) => describeAdminConfig({ get: (p) => (p === 'setup:codeTtlHours' ? h : undefined) }).problems.length;
    assert.ok(ok('setup.codeTtlHours', 720) && setup(720) === 0 && !ok('setup.codeTtlHours', 721) && setup(721) === 1);
    assert.ok(!ok('setup.registrationWhilePending', 'maybe'));
    assert.ok(!ok('sharedSecrets.maxSizeBytes', 0) && !ok('sharedSecrets.maxTtl', 0));
    for (const bad of [[{ host: 'peer.example' }], [{ host: 'peer.example', api: 'ftp://x' }], [{ host: 'peer.example', api: 'https://a/{username}', other: 1 }]]) {
      assert.ok(!ok('cmc.trustedPeers', bad), JSON.stringify(bad));
    }
  });

  it('[PCS3] never in the store: secrets, per-core settings, what is read before the store or once elsewhere; a row of one is not loaded', async () => {
    for (const key of NEVER) {
      assert.ok(!Object.prototype.hasOwnProperty.call(SCHEMA, key), key + ' is not a schema key');
      for (const k of Object.keys(SCHEMA)) assert.ok(!key.startsWith(k + '.') && !k.startsWith(key + '.'), k + ' overlaps ' + key);
      await assert.rejects(pc.setEntry(memoryKv(), key, 1, BY), (err) => err instanceof pc.UnknownKeyError, key);
    }
    // Each with a reason (the platform-scoped ones; the others are classified per core or secret).
    for (const key of ['services.email.method', 'services.email.mergeLanguage', 'services.email.defaultLang', 'oauth.issuer', 'oauth.perUserIssuer',
      'oauth.refreshTokenAbsoluteTTL', 'oauth.dpop.clockSkewSeconds', 'oauth.clientRevokeCheckSeconds', 'oauth.extensionHookTimeoutMs',
      'oauth.grantTypesSupported', 'oauth.clientMetadataDocuments.client.scope', 'cmc.allowedPrivateHosts', 'cmc.retryLoop.enabled', 'delegation.active',
      'letsEncrypt.atRestKey']) {
      assert.ok(typeof NOT_IN_STORE[key] === 'string', key + ' has its reason');
    }
    const { config, keys } = await load(files(), { 'cmc.allowedPrivateHosts': ['10.0.0.0/8'], 'delegation.active': false, 'services.email.method': 'microservice', 'sharedSecrets.maxSizeBytes': 512 });
    assert.deepEqual(keys, ['sharedSecrets.maxSizeBytes']);
    assert.deepEqual(config.get('cmc:allowedPrivateHosts'), DEFAULTS.cmc.allowedPrivateHosts);
    assert.equal(config.get('delegation:active'), true);
    assert.equal(config.get('services:email:method'), 'in-process');
  });

  it('[PCS4] the mail: each switch, the breaker, the template names, the hosts and the sender, as the senders read them', async () => {
    const local = files(PAGES);
    for (const kind of MAIL_SWITCH_KINDS) {
      const key = 'services.email.' + mailCapability.mailSwitchKey(kind);
      const { config, keys } = await load(local, { [key]: false });
      assert.deepEqual(keys, [key]);
      assert.equal(mailCapability.isMailKindSwitchedOnInConfig(config, kind), false, key);
      assert.equal(mailCapability.isMailKindSwitchedOn(config.get('services:email'), kind), false, key + ' in the block the senders read');
      for (const other of MAIL_SWITCH_KINDS.filter((k) => k !== kind)) assert.equal(mailCapability.isMailKindSwitchedOnInConfig(config, other), true, other);
    }
    {
      const { config } = await load(local, { 'services.email.enabled': false });
      assert.deepEqual(mailCapability.enabledMailKinds(config), []);
    }
    {
      const rows = { 'services.email.maxPerHour': 42, 'services.email.templateLinkHosts': ['cdn.example.com'], 'services.email.from.name': 'Lab', 'services.email.from.address': 'lab@example.com' };
      for (const key of MAIL_TEMPLATE_KEYS) rows['services.email.' + key] = 'custom-' + key.toLowerCase();
      const { config, keys } = await load(local, rows);
      assert.deepEqual(keys, Object.keys(rows).sort());
      const block = config.get('services:email');
      assert.equal(block.maxPerHour, 42, 'what mailBudgets reads');
      for (const key of MAIL_TEMPLATE_KEYS) assert.equal(block[key], 'custom-' + key.toLowerCase(), key + ' in the block the senders read');
      // A custom name of a mail carrying a secret is guarded as the shipped one is.
      const sensitive = sensitiveTemplates.sensitiveMailTypes(config);
      assert.ok(sensitive.has('custom-resetpasswordtemplate') && sensitive.has('reset-password'));
      assert.ok(sensitiveTemplates.templateLinkHosts(config).includes('cdn.example.com'));
      assert.equal(sensitiveTemplates.mailTemplateRules(config).linkHosts.includes('cdn.example.com'), true);
      assert.deepEqual(block.from, { name: 'Lab', address: 'lab@example.com' }, 'what a worker gives the mail component at its first send');
      assert.equal(block.smtp.host, DEFAULTS.services.email.smtp.host, 'the files\' other settings stay');
    }
  });

  it('[PCS5] the mail area\'s checks: a switch that needs a page this core lacks, mail off under the registration gate, the hosts the boot refuses', async () => {
    const noPages = files();
    const reader = (local) => fakeConfig(local);
    // The shipped reset mail is on: the files lack the page, so the problem is not the write's.
    assert.deepEqual(await pc.crossCheckProblems(reader(noPages), 'services.email.sendResetPassword', true), []);
    const off = files({ services: { email: { sendResetPassword: false } } });
    assert.match((await pc.crossCheckProblems(reader(off), 'services.email.sendResetPassword', true)).join(), /passwordResetPageURL/);
    assert.deepEqual(await pc.crossCheckProblems(reader(files(PAGES)), 'services.email.sendResetPassword', true), []);
    const gate = files({ ...PAGES, account: { emailVerification: { requireAtRegistration: true } }, services: { email: { smtp: { host: 'smtp.example.com' } } } });
    assert.deepEqual(await pc.crossCheckProblems(reader(gate), 'services.email.enabled', true), []);
    assert.match((await pc.crossCheckProblems(reader(gate), 'services.email.enabled', false)).join(), /requireAtRegistration/);
    assert.match((await pc.crossCheckProblems(reader(files()), 'services.email.templateLinkHosts', ['*.com'])).join(), /templateLinkHosts/);
    assert.deepEqual(await pc.crossCheckProblems(reader(files()), 'services.email.templateLinkHosts', ['cdn.example.com']), []);
    // At load too: a row the check refuses here is not applied here.
    const { keys, notApplied } = await load(off, { 'services.email.sendResetPassword': true });
    assert.deepEqual(keys, []);
    assert.match(notApplied.get('services.email.sendResetPassword').detail, /passwordResetPageURL/);
  });

  it('[PCS6] Let\'s Encrypt: on a core with its at-rest key only; the master\'s orchestrator starts, is rebuilt and stops with the rows', async () => {
    const withKey = files({ letsEncrypt: { atRestKey: AT_REST_KEY } });
    {
      const { keys, notApplied } = await load(files(), { 'letsEncrypt.enabled': true });
      assert.deepEqual(keys, []);
      assert.match(notApplied.get('letsEncrypt.enabled').detail, /atRestKey/);
    }
    const db = memoryKv();
    const config = fakeConfig(withKey);
    const started = [];
    let stopped = 0;
    const sw = createAcmeSwitch({
      config,
      start: async () => { started.push(acmeSettings(config)); return { orchestrator: { stop: () => { stopped++; } } }; },
      log: () => {}
    });
    const off = pc.onScopeLoaded(() => sw.apply());
    try {
      await pc.loadScope(config, db, 'core-pcs');
      await sw.apply();
      assert.equal(started.length, 0, 'off in the files');
      assert.ok(!offeredCapabilities(config).includes('certs'));
      await db.setPlatformKv(pc.ROW_PREFIX + 'letsEncrypt.enabled', row('letsEncrypt.enabled', true));
      await pc.loadScope(config, db, 'core-pcs');
      await sw.apply();
      assert.equal(started.length, 1, 'turned on by the row');
      assert.ok(sw.current() != null && offeredCapabilities(config).includes('certs'));
      await pc.loadScope(config, db, 'core-pcs');
      await sw.apply();
      assert.equal(started.length, 1, 'a load without a change does nothing');
      const rows = { 'letsEncrypt.staging': true, 'letsEncrypt.renewBeforeDays': 20, 'letsEncrypt.email': 'ops@example.com' };
      for (const [key, value] of Object.entries(rows)) {
        await db.setPlatformKv(pc.ROW_PREFIX + key, row(key, value));
        await pc.loadScope(config, db, 'core-pcs');
        await sw.apply();
        assert.equal(started.at(-1)[key.split('.')[1]], value, key + ': rebuilt with the row');
      }
      assert.equal(started.length, 4);
      assert.equal(stopped, 3, 'the previous one stopped each time');
      await db.deletePlatformKv(pc.ROW_PREFIX + 'letsEncrypt.enabled');
      await pc.loadScope(config, db, 'core-pcs');
      await sw.apply();
      assert.equal(stopped, 4, 'turned off by the removal of the row');
      assert.equal(sw.current(), null);
    } finally {
      off();
      await sw.stop();
    }
  });

  it('[PCS10] the master calls its reload hooks after each load, and bin/master.js runs its certificate orchestrator through the switch', async () => {
    const { startMasterPlatformConfig } = require('business/src/platformConfig/master.ts');
    const { stopPlatformConfigPolling } = require('business/src/platformConfig/boot.ts');
    const db = memoryKv();
    const config = fakeConfig(files());
    const master = await startMasterPlatformConfig({ config, db, logger: { info: () => {}, warn: () => {} } });
    let calls = 0;
    const off = master.onLoad(() => { calls++; });
    try {
      await master.reload();
      assert.equal(calls, 1, 'after a reload relayed from a worker');
      await pc.loadScope(config, db, 'core-pcs');
      assert.equal(calls, 2, 'after a check');
      off();
      await master.reload();
      assert.equal(calls, 2, 'removed');
    } finally {
      off();
      master.stop();
      stopPlatformConfigPolling();
    }
    const text = fs.readFileSync(path.join(ROOT, 'bin/master.js'), 'utf8');
    const loadAt = text.indexOf('.startMasterPlatformConfig(');
    const switchAt = text.indexOf('createAcmeSwitch(');
    assert.ok(loadAt > 0 && switchAt > loadAt, 'the switch is built after the master loads the platform configuration');
    assert.match(text.slice(switchAt), /await acmeSwitch\.apply\(\);\s*\n[\s\S]{0,200}masterPlatformConfig\.onLoad\(\(\) => acmeSwitch\.apply\(\)\)/, 'started through the switch and applied again at each load');
    assert.equal(text.match(/buildAcmeOrchestrator\(/g).length, 1, 'one place builds the orchestrator');
    assert.ok(text.indexOf('buildAcmeOrchestrator(') > text.indexOf('async function startAcme ()') && text.indexOf('buildAcmeOrchestrator(') < switchAt, 'inside the start the switch calls');
    assert.match(text, /acmeSwitch\.current\(\)/, 'force-renew asks the running one');
  });

  it('[PCS7] OAuth: the lifetimes, the graces, the developer space and each metadata documents leaf, as the readers give them', async () => {
    const rows = {
      'oauth.accessTokenTTL': 600,
      'oauth.refreshTokenTTL': 86400,
      'oauth.refreshReuseGraceSeconds': 5,
      'oauth.refreshRetireGraceSeconds': 30,
      'oauth.idTokenTTL': 900,
      'oauth.developerTerms': { url: 'https://example.com/terms', version: '2026-12' },
      'oauth.clientRegistration.limits.appsPerAccount': 3,
      'oauth.clientRegistration.limits.creationsPerDay': 2,
      'oauth.clientRegistration.audiences': ['https://api.example.com/']
    };
    const { config, keys } = await load(files(), rows);
    assert.deepEqual(keys, Object.keys(rows).sort());
    const lifetimes = platformLifetimes(config);
    assert.equal(lifetimes.accessTokenTTL, 600);
    assert.equal(lifetimes.refreshTokenTTL, 86400);
    assert.equal(lifetimes.refreshTokenAbsoluteTTL, DEFAULTS.oauth.refreshTokenAbsoluteTTL, 'the files\' cap stays');
    assert.equal(config.get('oauth:refreshReuseGraceSeconds'), 5, 'what refresh_token.ts reads at each replay');
    assert.equal(config.get('oauth:refreshRetireGraceSeconds'), 30, 'what the session refresh reads');
    assert.equal(idTokenTTL(config), 900);
    assert.deepEqual(developer.developerTerms(config), rows['oauth.developerTerms']);
    assert.deepEqual(developer.developerLimits(config), { appsPerAccount: 3, creationsPerDay: 2 });
    assert.deepEqual(developer.developerAudiences(config), ['https://api.example.com/']);
    // The developer space's check: an audience it refuses is refused at write.
    assert.equal((await pc.crossCheckProblems(fakeConfig(files()), 'oauth.clientRegistration.audiences', ['http://api.example.com/'])).length > 0, true);

    // Client metadata documents: each leaf, on a block the files complete.
    const local = files({ oauth: { clientMetadataDocuments: { client: { scope: 'openid', allowedAudiences: ['https://api.example.com/'] } } } });
    const META = {
      mode: 'allowList',
      allowedHosts: ['apps.example.com'],
      deniedHosts: ['bad.example.com'],
      cacheSeconds: 120,
      staleGraceSeconds: 60,
      negativeCacheSeconds: 30,
      fetchTimeoutMs: 2000,
      maxDocumentBytes: 4096,
      fetchesPerMinute: 30,
      newClientsPerMinute: 5,
      unconsentedRowSeconds: 900,
      authMethods: ['private_key_jwt'],
      'client.launchTypes': ['web'],
      'client.subjectType': 'public',
      'client.maxEntries': 10,
      'client.offlineAccessAllowed': false,
      'client.accessTokenTTL': 300,
      'client.refreshTokenTTL': 7200,
      'client.refreshTokenAbsoluteTTL': 86400,
      'client.regions': ['eu']
    };
    const metaRows = Object.fromEntries(Object.entries(META).map(([k, v]) => ['oauth.clientMetadataDocuments.' + k, v]));
    const meta = await load(local, metaRows);
    assert.deepEqual(meta.keys, Object.keys(metaRows).sort(), 'every leaf applied: ' + JSON.stringify([...meta.notApplied]));
    const settings = clientMetadataSettings(meta.config);
    for (const [leaf, value] of Object.entries(META)) {
      const got = leaf.split('.').reduce((n, s) => n[s], settings);
      assert.deepEqual(got, value, leaf);
    }
    assert.ok(settings.client.scope.length > 0, 'the files\' template scope stays');
    // A leaf that makes the block refused (the area would read it as off) is not written.
    assert.ok((await pc.crossCheckProblems(fakeConfig(files()), 'oauth.clientMetadataDocuments.mode', 'any')).length > 0, 'any without a template');
    assert.deepEqual(await pc.crossCheckProblems(fakeConfig(local), 'oauth.clientMetadataDocuments.mode', 'any'), []);
  });

  it('[PCS8] cross-account messaging: pinned peers and peer hosts (with the cmc check), the member access budgets and lifetimes', async () => {
    const rows = {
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
      'cmc.memberAccess.allowNameOnly': false
    };
    const { config, keys } = await load(files(), rows);
    assert.deepEqual(keys, Object.keys(rows).sort());
    assert.deepEqual(config.get('cmc:trustedPeers'), rows['cmc.trustedPeers'], 'what cmcVerifierSettings reads at each verification');
    assert.deepEqual(config.get('cmc:allowedPeerHosts'), ['partner.example'], 'what the peer policy reads at each call');
    assert.deepEqual(describeCmcConfig(config.get('cmc')).problems, []);
    const limits = memberMintLimitsFromConfig(config);
    assert.deepEqual([limits.mint, limits.ask, limits.chat], [{ burst: 20, perMinute: 10 }, { burst: 40, perMinute: 30 }, { burst: 6, perMinute: 5 }]);
    // Read when the API methods are registered (a restart of the workers).
    assert.deepEqual(memberAccessOptionsFromConfig(config), { defaultTtl: 7200, minTtl: 120, maxTtl: 86400, allowNameOnly: false });
    // A pinned peer the cmc check refuses (http without cluster.allowInsecurePeerUrl) is refused at write.
    const http = [{ host: 'health.example.org', api: 'http://api.example.org/pryv/{username}/' }];
    assert.ok((await pc.crossCheckProblems(fakeConfig(files()), 'cmc.trustedPeers', http)).length > 0);
    assert.deepEqual(await pc.crossCheckProblems(fakeConfig(files({ cluster: { allowInsecurePeerUrl: true } })), 'cmc.trustedPeers', http), []);
  });

  it('[PCS9] delegation, shared secrets and the setup, as their readers give them; shared secrets stay on while SSO is', async () => {
    const rows = {
      'delegation.maxPendingInvitesReceived': 7,
      'delegation.maxPendingInvitesSent': 3,
      'delegation.accountCreation.followRegistrationPolicy': false,
      'delegation.accountCreation.maxPerDay': 2,
      'sharedSecrets.enabled': false,
      'sharedSecrets.maxSizeBytes': 1024,
      'sharedSecrets.maxTtl': 3600,
      'setup.codeTtlHours': 2,
      'setup.registrationWhilePending': 'open'
    };
    const { config, keys } = await load(files(), rows);
    assert.deepEqual(keys, Object.keys(rows).sort());
    assert.deepEqual(delegationLimits(config), { maxPendingInvitesReceived: 7, maxPendingInvitesSent: 3, followRegistrationPolicy: false, accountCreationMaxPerDay: 2 });
    assert.equal(config.get('sharedSecrets:enabled'), false, 'what shared-secrets.ts reads at each call');
    assert.equal(config.get('sharedSecrets:maxSizeBytes'), 1024);
    assert.equal(config.get('sharedSecrets:maxTtl'), 3600);
    const setup = describeAdminConfig(config).value.setup;
    assert.equal(setup.codeTtlMs, 2 * 3600 * 1000);
    assert.equal(setup.registrationWhilePending, 'open');
    // SSO hands its token through a shared secret only.
    const sso = files({ sso: { enabled: true } });
    assert.match((await pc.crossCheckProblems(fakeConfig(sso), 'sharedSecrets.enabled', false)).join(), /sso/);
    const withSso = await load(sso, { 'sharedSecrets.enabled': false });
    assert.deepEqual(withSso.keys, [], 'not applied on a core running SSO');
  });
});
