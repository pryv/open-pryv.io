/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PLCS] the keys the platform store may hold: every key classified
 * `platform` in the effective-configuration rules is in the schema or listed
 * as staying in the files with a reason; schema keys are platform keys with
 * valid names, none inside another, each with a usable schema.
 */

const assert = require('node:assert/strict');
const { RULES, findRule, matchScore } = require('business/src/effectiveConfig/classification.ts');
const { SCHEMA, NOT_IN_STORE, isValidKeyName } = require('business/src/platformConfig/schema.ts');
const { CAPABILITY_NAMES } = require('business/src/admin/capabilities.ts');
const { createValidator } = require('utils/src/jsonValidator.ts');

/**
 * What makes a value schema unbounded or open: a node without a type or an
 * enum, a string without `maxLength`, an array without `maxItems` or `items`,
 * an object without `additionalProperties: false`, a property named
 * `__proto__`, `constructor` or `prototype`. Answers the problems found.
 */
function boundedSchemaProblems (schema, path = '#') {
  const problems = [];
  if (schema == null || typeof schema !== 'object') return [path + ': not a schema'];
  if (Array.isArray(schema.enum)) return problems;
  const types = Array.isArray(schema.type) ? schema.type : (schema.type != null ? [schema.type] : []);
  if (types.length === 0) return [path + ': no type nor enum'];
  if (types.includes('string') && typeof schema.maxLength !== 'number') problems.push(path + ': string without maxLength');
  if (types.includes('array')) {
    if (typeof schema.maxItems !== 'number') problems.push(path + ': array without maxItems');
    if (schema.items == null) problems.push(path + ': array without items');
    else problems.push(...boundedSchemaProblems(schema.items, path + '/items'));
  }
  if (types.includes('object')) {
    if (schema.additionalProperties !== false) problems.push(path + ': object without additionalProperties: false');
    for (const [name, sub] of Object.entries(schema.properties ?? {})) {
      if (['__proto__', 'constructor', 'prototype'].includes(name)) problems.push(path + ': property ' + name);
      else problems.push(...boundedSchemaProblems(sub, path + '/' + name));
    }
    // Keys by pattern: bounded in number, each value bounded too.
    const patterns = Object.entries(schema.patternProperties ?? {});
    if (patterns.length > 0 && typeof schema.maxProperties !== 'number') problems.push(path + ': patternProperties without maxProperties');
    for (const [pattern, sub] of patterns) problems.push(...boundedSchemaProblems(sub, path + '/~' + pattern));
  }
  return problems;
}

/**
 * Whether a value `schema` admits a member at `rest` (segments, `*` for any
 * item or member): false where a closed object or an array of closed items
 * leaves it out.
 */
function schemaAdmits (schema, rest) {
  if (rest.length === 0) return true;
  if (schema == null || typeof schema !== 'object') return false;
  const [head, ...tail] = rest;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('array') && (head === '*' || /^\d+$/.test(head))) return schemaAdmits(schema.items, tail);
  if (!types.includes('object')) return false;
  if (head === '*') {
    const subs = [...Object.values(schema.properties ?? {}), ...Object.values(schema.patternProperties ?? {})];
    return schema.additionalProperties !== false || subs.some((s) => schemaAdmits(s, tail));
  }
  if (schema.properties?.[head] != null) return schemaAdmits(schema.properties[head], tail);
  const byPattern = Object.entries(schema.patternProperties ?? {}).find(([re]) => new RegExp(re).test(head));
  if (byPattern != null) return schemaAdmits(byPattern[1], tail);
  return schema.additionalProperties !== false;
}

describe('[PLCS] platform configuration schema', function () {
  it('[PLCS1] every platform-scoped rule is in the schema or in the not-in-store list with a reason', () => {
    const missing = [];
    for (const rule of RULES.filter((r) => r.scope === 'platform')) {
      const pattern = rule.pattern.join('.');
      if (Object.prototype.hasOwnProperty.call(SCHEMA, pattern)) continue;
      const covering = Object.keys(NOT_IN_STORE).filter((p) => matchScore(p.split('.'), rule.pattern) >= 0);
      if (covering.length === 0) missing.push(pattern);
    }
    assert.deepEqual(missing, [], 'platform keys with neither a schema entry nor a reason in NOT_IN_STORE');
    for (const [pattern, reason] of Object.entries(NOT_IN_STORE)) {
      assert.ok(typeof reason === 'string' && reason.length > 10, 'reason of ' + pattern);
      assert.ok(!Object.prototype.hasOwnProperty.call(SCHEMA, pattern), pattern + ' is both in the schema and not in the store');
    }
  });

  it('[PLCS2] each not-in-store pattern names platform keys (no stale line)', () => {
    const platformRules = RULES.filter((r) => r.scope === 'platform');
    for (const pattern of Object.keys(NOT_IN_STORE)) {
      const covers = platformRules.some((r) => matchScore(pattern.split('.'), r.pattern) >= 0);
      assert.ok(covers, pattern + ' covers no platform rule');
    }
  });

  it('[PLCS3] schema keys: valid names, classified platform, none inside another, valid entries', () => {
    const keys = Object.keys(SCHEMA);
    const capabilities = new Set(CAPABILITY_NAMES);
    const validator = createValidator();
    for (const key of keys) {
      assert.ok(isValidKeyName(key), 'name of ' + key);
      assert.equal(findRule(key.split('.'))?.scope, 'platform', key + ' is classified platform');
      for (const other of keys) assert.ok(other === key || !other.startsWith(key + '.'), other + ' is inside ' + key);
      const def = SCHEMA[key];
      assert.ok(['live', 'restart', 'host-restart'].includes(def.appliesAt), 'appliesAt of ' + key);
      assert.equal(typeof def.sensitive, 'boolean', 'sensitive of ' + key);
      assert.ok(def.stepUp === undefined || typeof def.stepUp === 'boolean', 'stepUp of ' + key);
      assert.ok(def.ownerOnly === undefined || typeof def.ownerOnly === 'boolean', 'ownerOnly of ' + key);
      assert.ok(def.portalOrigin === undefined || typeof def.portalOrigin === 'boolean', 'portalOrigin of ' + key);
      assert.ok(def.crossCheck === undefined || typeof def.crossCheck === 'function', 'crossCheck of ' + key);
      assert.ok(capabilities.has(def.capability), 'capability of ' + key);
      assert.equal(validator.validateSchema(def.schema), true, 'schema of ' + key);
    }
  });

  it('[PLCS5] a schema key is public, or a sealed secret classified secret or opaque; none is under a YAML-only or secret line, nor never in the store; every secret or opaque value outside the schemas is accounted for', () => {
    const { CORE_SCHEMA, NEVER_IN_STORE, secretOf, earlyLocalCheck } = require('business/src/platformConfig/schema.ts');
    const closed = Object.entries(NOT_IN_STORE).filter(([, reason]) => reason.startsWith('secret') || reason.startsWith('YAML-only'));
    // Classified secret or opaque, or held by leaves that all are (the SMTP user and password).
    const isHidden = (cls) => cls === 'secret' || cls === 'opaque';
    // A secret whose other leaves are shown by the effective configuration (the issuer, client id and label of
    // each provider), its secret leaf classified secret (the client secret): sealed whole in the store.
    // Likewise the kid of each OpenID Connect signing key, its PEM classified secret.
    const MIXED_SECRETS = ['sso.providers', 'oauth.signingKeys'];
    const hidden = (segments) => {
      if (isHidden(findRule(segments)?.class)) return true;
      const under = RULES.filter((r) => r.pattern.length > segments.length && r.pattern.slice(0, segments.length).join('.') === segments.join('.'));
      if (MIXED_SECRETS.includes(segments.join('.'))) return under.some((r) => r.class === 'secret');
      return under.length > 0 && under.every((r) => isHidden(r.class));
    };
    for (const [family, schema] of [['platform', SCHEMA], ['core', CORE_SCHEMA]]) {
      for (const [key, def] of Object.entries(schema)) {
        const segments = key.split('.');
        // (1) shown in clear by the effective configuration, or a secret (sealed, never answered) whose value is redacted there.
        if (secretOf(def) != null) assert.ok(hidden(segments), family + ' ' + key + ' is a secret: classified secret or opaque');
        // (A mail service's URL is shown by its origin there: a row of it refuses credentials in it.)
        else if (family === 'core' && key === 'services.email.url') assert.equal(findRule(segments)?.class, 'url-origin', key);
        else assert.equal(findRule(segments)?.class, 'public', family + ' ' + key + ' is shown in clear by the effective configuration');
        // (2) never under a closed line.
        if (family === 'platform') {
          for (const [pattern, reason] of closed) assert.ok(matchScore(pattern.split('.'), segments) < 0, key + ' is under ' + pattern + ' (' + reason + ')');
        }
        for (const pattern of Object.keys(NEVER_IN_STORE)) {
          assert.ok(matchScore(pattern.split('.'), segments) < 0, key + ' is never in the store (' + pattern + ')');
          // Nor the parent of one (an object row would hold it as a leaf), unless its closed schema leaves that leaf out
          // (a stored signing key holds its PEM, never `privateKeyFile`).
          const p = pattern.split('.');
          const parent = p.length > segments.length && matchScore(p.slice(0, segments.length), segments) >= 0;
          assert.ok(!parent || !schemaAdmits(def.schema, p.slice(segments.length)), key + ' holds ' + pattern + ', never in the store');
        }
        // (3) a secret is sensitive and owner-only; its destination keys are keys of its family, owner-only and step-up;
        // it has no floor order nor local check (their messages and the dry run quote values), but the
        // early check on an early key (it takes no value).
        if (secretOf(def) != null) {
          assert.ok(def.sensitive === true && def.ownerOnly === true && def.stepUp === true, key);
          for (const dest of secretOf(def).boundTo) assert.ok(schema[dest]?.ownerOnly === true && schema[dest]?.stepUp === true, key + ' -> ' + dest);
          for (const field of ['floor', 'floorRead', 'lengthenOnlyLocal']) assert.equal(def[field], undefined, key + ' is a secret: no ' + field);
          if (def.early === true) assert.equal(def.localCheck, earlyLocalCheck, key + ' is an early secret: the early check only');
          else assert.equal(def.localCheck, undefined, key + ' is a secret: no localCheck');
        }
      }
    }
    // (4) a rule classified secret or opaque is in a schema (sealed), never in the store, or listed here as not yet.
    const NOT_YET = [
      // Later: invitation tokens (own rows).
      'invitationTokens',
      // The legacy SMS endpoints stay a file-only model.
      'services.mfa.sms.endpoints'
    ];
    // Sealed in a row of its own, bound to its endpoint, written by a write-only API: the telemetry headers.
    const OWN_ROWS = ['observability.otlp.headers'];
    // A key of a schema, or a leaf of one (the SMTP user and password, sealed as one object).
    const inSchema = (pattern) => [SCHEMA, CORE_SCHEMA].some((s) => Object.keys(s).some((k) => k === pattern || pattern.startsWith(k + '.')));
    const missing = [];
    for (const rule of RULES.filter((r) => r.class === 'secret' || r.class === 'opaque')) {
      const pattern = rule.pattern.join('.');
      if (inSchema(pattern) || NOT_YET.includes(pattern) || OWN_ROWS.includes(pattern)) continue;
      if (Object.keys(NEVER_IN_STORE).some((p) => matchScore(p.split('.'), rule.pattern) >= 0)) continue;
      missing.push(pattern);
    }
    assert.deepEqual(missing, [], 'secret or opaque keys neither in a schema, nor never in the store, nor listed as not yet');
  });

  it('[PLCS7] an administration, authentication or second-factor setting (admin.*, auth.*, services.mfa.*) in the schema is owner-only and step-up, and either has a floor order or is listed here as a replace-and-pin key', () => {
    // A replace-and-pin row replaces the files' value; a core that keeps its
    // own pins the key. Those that decide who may sign in have a guard: the
    // trusted applications (the lockout guard of the calling portal). A key
    // with a floor order: a core's own stricter value stays (`floor`).
    // The second factor by SMS: its switch, mode, default method, enrolment keys and endpoints have no order.
    const REPLACE_AND_PIN = ['auth.emailVerificationPageURL', 'auth.passwordResetPageURL', 'auth.trustedApps', 'auth.usernameChangeLimit',
      'services.mfa.defaultMethod', 'services.mfa.methods.sms.active', 'services.mfa.methods.sms.contentKeys', 'services.mfa.methods.sms.endpoints',
      'services.mfa.methods.sms.mode'];
    const keys = Object.keys(SCHEMA).filter((key) => /^(admin\.|auth\.|services\.mfa\.)/.test(key));
    assert.deepEqual(keys.filter((key) => SCHEMA[key].floor == null).sort(), REPLACE_AND_PIN.sort());
    for (const key of keys) {
      assert.equal(SCHEMA[key].ownerOnly, true, key + ' is owner-only');
      assert.equal(SCHEMA[key].stepUp, true, key + ' needs a recent second factor');
      if (key.startsWith('services.mfa.') && !REPLACE_AND_PIN.includes(key)) assert.ok(SCHEMA[key].floor != null, key + ' has a floor order');
    }
    // The SMS limits: a row never turns one off (0 stays a file line).
    for (const key of Object.keys(SCHEMA).filter((k) => k.startsWith('services.mfa.methods.sms.sendLimits.'))) {
      assert.ok(SCHEMA[key].schema.minimum >= 1, key);
    }
    assert.ok(keys.filter((key) => SCHEMA[key].floor != null).length >= 20, 'the sign-in policy keys');
  });

  it('[PLCSA] an allow-list and a page where users sign in or grant is owner-only and step-up; so is a key that decides which origins may administer, with the lockout guard', () => {
    const lists = Object.keys(SCHEMA).filter((key) => /(^|\.)(allowedPrivateHosts|logoHosts|returnOrigins|trustedAuthUrls|allowedOrigins)$/.test(key));
    // `webhooks.allowedPrivateHosts` stays in each core's files ([PCD6]).
    assert.deepEqual(lists.sort(), ['access.logoHosts', 'access.returnOrigins', 'access.trustedAuthUrls', 'oauth.logoHosts', 'portal.cors.allowedOrigins']);
    const pages = ['access.defaultAuthUrl', 'auth.emailVerificationPageURL', 'auth.passwordResetPageURL', 'oauth.consentUrl', 'service.account'];
    for (const key of [...lists, ...pages]) assert.ok(SCHEMA[key].ownerOnly === true && SCHEMA[key].stepUp === true, key);
    const guarded = Object.keys(SCHEMA).filter((key) => SCHEMA[key].portalOrigin === true).sort();
    assert.deepEqual(guarded, ['portal.cors.allowedOrigins', 'portal.site', 'portal.url'], 'what allowedPortalOrigins reads');
    for (const key of guarded) assert.ok(SCHEMA[key].ownerOnly === true && SCHEMA[key].stepUp === true && typeof SCHEMA[key].crossCheck === 'function', key);
  });

  it('[PLCS8] a key of another capability than `config` names one whose `<capability>:write` permission exists (the write checks it)', () => {
    // The /system gate admits a write on `config:write`; the method then asks
    // `<capability>:write` at scope platform (api-server [SYPC13]).
    const { isPermission } = require('business/src/admin/permissions.ts');
    for (const [key, def] of Object.entries(SCHEMA)) {
      if (def.capability === 'config') continue;
      assert.ok(isPermission(def.capability + ':write'), key + ': ' + def.capability + ':write');
    }
    assert.ok(Object.values(SCHEMA).some((d) => d.capability === 'oauthClients'), 'the registration policy is of capability oauthClients');
  });

  it('[PLCS10] the registration policy keys: one per leaf, step-up, live, and every value they accept is accepted by the OAuth policy check', () => {
    const cv = require('oauth2/src/clientValidation.ts');
    const { CLIENT_REGISTRATION_LEVELS, MAX_GRANTS_LIMIT } = require('business/src/platformConfig/schema.ts');
    assert.deepEqual([...CLIENT_REGISTRATION_LEVELS], [...cv.VALIDATION_LEVELS]);
    assert.equal(MAX_GRANTS_LIMIT, cv.MAX_GRANTS_LIMIT);
    // The developer space's limits and audiences are [PSV7]'s.
    const keys = Object.keys(SCHEMA).filter((k) => k.startsWith('oauth.clientRegistration.') && !/^oauth\.clientRegistration\.(limits\.|audiences$)/.test(k));
    const expected = ['oauth.clientRegistration.mode', 'oauth.clientRegistration.whoMayRegister'];
    for (const level of cv.VALIDATION_LEVELS) for (const s of ['consent', 'scopeTemplate', 'maxGrants']) expected.push(`oauth.clientRegistration.levels.${level}.${s}`);
    assert.deepEqual(keys.sort(), expected.sort());
    const v = createValidator();
    const samples = {
      mode: ['curated', 'delegated'],
      whoMayRegister: ['anyAccount', 'validatedPublishers'],
      consent: ['allow', 'testers', 'refuse'],
      scopeTemplate: ['openid', 'openid profile pryv:read:diary', 'a:b/c-d.e~f'],
      maxGrants: [1, 50, MAX_GRANTS_LIMIT]
    };
    const refused = {
      mode: ['open', 'Curated', '', null],
      whoMayRegister: ['everyone', null],
      consent: ['deny', null],
      scopeTemplate: ['', ' openid', 'openid  profile', 'a\nb', 'a"b', 'a\\b', 'x'.repeat(2001), ['openid']],
      maxGrants: [0, -1, 1.5, MAX_GRANTS_LIMIT + 1, '10', null]
    };
    for (const key of keys) {
      const def = SCHEMA[key];
      assert.equal(def.capability, 'oauthClients', key);
      assert.equal(def.stepUp, true, key + ' needs a recent second factor');
      assert.equal(def.sensitive, false, key + ': the value stays shown');
      assert.equal(def.appliesAt, 'live', key + ' is read at use');
      const leaf = key.split('.').pop();
      for (const value of samples[leaf]) {
        assert.equal(v.validate(value, def.schema), true, key + ' accepts ' + JSON.stringify(value));
        // As the merged configuration then reads it, on a core with an extension (no problem, never fail closed).
        const block = {};
        const path = key.split('.').slice(2);
        let node = block;
        for (const seg of path.slice(0, -1)) node = node[seg] = {};
        node[path[path.length - 1]] = value;
        assert.deepEqual(cv.describeClientRegistrationConfig(block, { extensionInstalled: true }).problems, [], key + ' = ' + JSON.stringify(value));
      }
      for (const value of refused[leaf]) assert.equal(v.validate(value, def.schema), false, key + ' refuses ' + JSON.stringify(value));
    }
  });

  it('[PLCS11] `delegated` does not apply on a core without an OAuth extension (local check); other values apply everywhere', () => {
    const def = SCHEMA['oauth.clientRegistration.mode'];
    const reader = (local) => ({ get: () => { throw new Error('reads the local value only'); }, getLocal: (p) => p === 'customExtensions:oauthExtension' ? local : undefined });
    assert.match(def.localCheck(reader(''), 'delegated'), /no OAuth extension/);
    assert.match(def.localCheck(reader(null), 'delegated'), /stays curated/);
    assert.equal(def.localCheck(reader('/opt/ext/oauth.js'), 'delegated'), null);
    assert.equal(def.localCheck(reader(''), 'curated'), null);
    // And the erasure ledger's retention: a row applies on a core only when it keeps the records at least as long ([PCD3]);
    // Let's Encrypt turned on where the files hold its at-rest key, never off where the files turn it on ([PSV6], [PSV12]).
    const checked = (key) => key === 'oauth.clientRegistration.mode' || /^oauth\.clientRegistration\.levels\.[A-Za-z]+\.scopeTemplate$/.test(key) ||
      key === 'accountErasure.ledger.retentionDays' || key === 'letsEncrypt.enabled' ||
      // The keys read before the store answers, where a boot cache is ([PCK22]); the account quotas where the data store counts them ([PCK20]).
      SCHEMA[key].early === true || /^limits\.(account|fields|accesses|events)\./.test(key) ||
      // The adapter routes, where this core's files give one of the row's routes an upstream ([PSR6]).
      key === 'adapterRoutes' ||
      // The event deletion records' retention: kept at least as long as this core's files ([PDX8B]).
      key === 'versioning.deletionRecords.retentionDays';
    for (const [key, d] of Object.entries(SCHEMA)) if (!checked(key)) assert.equal(d.localCheck, undefined, key);
    // A row of the event deletion records' retention: 0 always; more than 0 only at least as long as the files (0 forever).
    const retention = SCHEMA['versioning.deletionRecords.retentionDays'];
    const files = (local) => ({ get: () => { throw new Error('reads the local value only'); }, getLocal: (p) => p === 'versioning:deletionRecords:retentionDays' ? local : undefined });
    assert.equal(retention.lengthenOnlyLocal, true);
    assert.equal(retention.localCheck(files(0), 0), null);
    assert.match(retention.localCheck(files(0), 30), /forever/);
    assert.match(retention.localCheck(files(undefined), 30), /forever/);
    assert.match(retention.localCheck(files(30), 10), /at least as long/);
    for (const ok of [30, 60, 0]) assert.equal(retention.localCheck(files(30), ok), null, String(ok));
    // The scope templates: checked by the installed OAuth grammar; with none installed (here), never refused.
    for (const [key, d] of Object.entries(SCHEMA)) {
      if (key.endsWith('.scopeTemplate')) assert.equal(d.localCheck(reader(''), 'any:token'), null, key);
    }
  });

  it('[PLCS12] the portal keys: what the schema accepts the administration configuration accepts', () => {
    const { describeAdminConfig } = require('business/src/admin/config.ts');
    const { PORTAL_SPACES } = require('business/src/admin/portalDefaults.ts');
    const v = createValidator();
    const reader = (tree) => ({ get: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree) });
    const accepted = {
      'portal.spaces': [['admin'], ['developer'], ['admin', 'developer'], ['developer', 'admin']],
      'portal.modules.disabled': [[], ['users'], ['x-example', 'a.b_c-1']],
      'portal.modules.order': [[], ['config', 'users']]
    };
    const refused = {
      'portal.spaces': [[], ['admin', 'admin'], ['other'], 'admin', null],
      'portal.modules.disabled': [['-x'], ['a b'], [''], ['a'.repeat(101)], 'users', [3], Array.from({ length: 101 }, (_, i) => 'm' + i)],
      'portal.modules.order': [['users', 'users'], [null]]
    };
    assert.deepEqual(SCHEMA['portal.spaces'].schema.items.enum, [...PORTAL_SPACES]);
    for (const [key, values] of Object.entries(accepted)) {
      assert.equal(SCHEMA[key].appliesAt, 'live', key);
      assert.equal(SCHEMA[key].capability, 'config', key);
      for (const value of values) {
        assert.equal(v.validate(value, SCHEMA[key].schema), true, key + ' accepts ' + JSON.stringify(value));
        const tree = {};
        const path = key.split('.');
        let node = tree;
        for (const seg of path.slice(0, -1)) node = node[seg] = {};
        node[path[path.length - 1]] = value;
        assert.deepEqual(describeAdminConfig(reader(tree)).problems, [], key + ' = ' + JSON.stringify(value));
      }
      for (const value of refused[key]) assert.equal(v.validate(value, SCHEMA[key].schema), false, key + ' refuses ' + JSON.stringify(value));
    }
  });

  it('[PLCS13] no schema key is read by bin/master.js before it loads the platform configuration; a schema key it reads after applies live or at a host restart', () => {
    // The master loads the store's values right after the storages
    // (platformConfig/master.ts). What it reads before that is the floor: how to
    // reach the store and this core's identity, never a key the store holds.
    // What it reads after follows the store, but a restart of the workers does
    // not restart the master: such a key is `live` (read at use) or
    // `host-restart`, never `restart`.
    //
    // 1. The configuration paths bin/master.js reads itself, before and after the load.
    // 2. The source file of each module it requires from components/ or
    //    storages/ (the worker entry points `bin/server` excepted), on the
    //    side of the load where it is required: a read of a schema key, of a
    //    part of one, or of an object holding one (`get('oauth')`, ...).
    // Limit: a literal `.get('...')` / `.getLocal('...')` in those files only;
    // a path built at run time, or a read in a module those modules load in
    // turn, is not seen.
    const fs = require('node:fs');
    const path = require('node:path');
    const PRE_LOAD_PATHS = ['core', 'cluster.discoveryEnabled', 'dns.domain', 'storages'];
    const root = path.resolve(require.resolve('business/package.json'), '../../..');
    const masterFile = path.join(root, 'bin/master.js');
    const text = fs.readFileSync(masterFile, 'utf8');
    const storagesAt = text.indexOf("require('../storages/index.ts').init(config");
    const loadAt = text.indexOf('.startMasterPlatformConfig(');
    assert.ok(storagesAt > 0 && loadAt > storagesAt, 'the master loads the platform configuration after the storages');
    assert.ok(text.slice(storagesAt, loadAt).split('\n').length < 15, 'right after the storages');
    const overlaps = (a, b) => a === b || a.startsWith(b + '.') || b.startsWith(a + '.');
    const readsOf = (source, re) => [...source.matchAll(re)].map((m) => m[1].split(':').join('.'));
    const MASTER_READ = /config\.get\(['"]([A-Za-z][^'"]*)['"]/g;
    const MODULE_READ = /\.get(?:Local)?\(\s*['"`]([A-Za-z][\w:.-]*)['"`]\s*\)/g;

    const before = text.slice(0, loadAt);
    const after = text.slice(loadAt);
    for (const p of readsOf(before, MASTER_READ)) {
      assert.ok(PRE_LOAD_PATHS.some((m) => p === m || p.startsWith(m + '.')), 'bin/master.js reads ' + p + ' before the load: add it to the floor list');
    }
    // A key read before the load (`early`) reaches the master through its boot
    // cache (platformConfig/bootCache.ts, read at the boiler's init); the others never.
    const lateKeys = Object.keys(SCHEMA).filter((key) => SCHEMA[key].early !== true);
    for (const key of lateKeys) {
      for (const m of PRE_LOAD_PATHS) assert.ok(!overlaps(key, m), key + ' is read by bin/master.js before the load (' + m + ')');
    }

    const modulesOf = (source) => {
      const out = new Set();
      for (const [, spec] of source.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
        if (/\/bin\/server$/.test(spec)) continue;
        let file = null;
        if (/^\.\.\/(components|storages)\//.test(spec)) file = path.resolve(path.dirname(masterFile), spec);
        else if (/^(business|audit)\/src\//.test(spec)) file = path.join(root, 'components', spec);
        if (file != null && fs.existsSync(file)) out.add(file);
      }
      return out;
    };
    const modulesBefore = modulesOf(before);
    const modulesAfter = modulesOf(after);
    assert.ok(modulesBefore.size + modulesAfter.size > 20, 'the modules of bin/master.js are found');
    const hits = [];
    for (const file of modulesBefore) {
      for (const p of readsOf(fs.readFileSync(file, 'utf8'), MODULE_READ)) {
        for (const key of lateKeys) if (overlaps(key, p)) hits.push(path.relative(root, file) + ' reads ' + p + ' (' + key + ') before the load');
      }
    }
    const afterReads = [...readsOf(after, MASTER_READ).map((p) => ['bin/master.js', p])];
    for (const file of modulesAfter) {
      if (modulesBefore.has(file)) continue;
      for (const p of readsOf(fs.readFileSync(file, 'utf8'), MODULE_READ)) afterReads.push([path.relative(root, file), p]);
    }
    // Read by the master after the load to check them and log them (a row that
    // fails the checks is not served, never stops the boot) and to republish the
    // site names (`followHostedSiteNames`): it serves neither, the workers do.
    const MASTER_CHECKS_ONLY = ['hostedSites', 'adapterRoutes'];
    for (const [where, p] of afterReads) {
      for (const [key, def] of Object.entries(SCHEMA)) {
        if (MASTER_CHECKS_ONLY.includes(key)) continue;
        if (overlaps(key, p) && def.appliesAt === 'restart' && def.early !== true) hits.push(where + ' reads ' + p + ' (' + key + ', appliesAt restart: the master is not restarted with the workers)');
      }
    }
    assert.deepEqual([...new Set(hits)], [], 'bin/master.js reads a store key it cannot apply');
  });

  it('[PLCS14] platform.configStore: validated from the files; localOnly names keys or prefixes of keys', () => {
    const { describeConfigStore, configStoreSettings, isPinnedLocal } = require('business/src/platformConfig/localSwitch.ts');
    const reader = (cs) => ({ get: () => { throw new Error('reads the local value only'); }, getLocal: (p) => p === 'platform:configStore:ignore' ? cs.ignore : p === 'platform:configStore:localOnly' ? cs.localOnly : undefined });
    assert.deepEqual(describeConfigStore(reader({})), { problems: [], warnings: [] });
    assert.deepEqual(configStoreSettings(reader({})), { ignore: false, localOnly: [], secrets: true, startWithoutStore: true });
    const ok = reader({ ignore: false, localOnly: ['oauth.clientRegistration', 'portal.spaces', 'portal.spaces'] });
    assert.deepEqual(describeConfigStore(ok).problems, []);
    const settings = configStoreSettings(ok);
    assert.deepEqual(settings.localOnly, ['oauth.clientRegistration', 'portal.spaces']);
    assert.equal(isPinnedLocal(settings, 'oauth.clientRegistration.levels.nonValidated.consent'), true);
    assert.equal(isPinnedLocal(settings, 'portal.spaces'), true);
    assert.equal(isPinnedLocal(settings, 'portal.modules.order'), false);
    assert.equal(isPinnedLocal(settings, 'oauth.clientRegistrationX'), false);
    for (const bad of [{ ignore: 'yes' }, { localOnly: 'service.name' }, { localOnly: ['service.nope'] }, { localOnly: ['oauth.client'] }, { localOnly: [3] },
      { localOnly: Array.from({ length: 201 }, () => 'service.name') }]) {
      assert.equal(describeConfigStore(reader(bad)).problems.length, 1, JSON.stringify(bad));
    }
    assert.equal(configStoreSettings(reader({ ignore: true })).ignore, true);
    assert.equal(describeConfigStore(reader({ ignore: true, localOnly: ['service.name'] })).warnings.length, 1, 'localOnly is moot under ignore');
  });

  it('[PLCS9] the values the schema refuses', () => {
    const { createValidator: make } = require('utils/src/jsonValidator.ts');
    const v = make();
    const ok = (key, value) => v.validate(value, SCHEMA[key].schema) === true;
    assert.equal(ok('service.name', 'Pryv Lab'), true);
    for (const bad of ['a\nb', 'tab\there', 'nul\u0000', 'del\u007f', '']) assert.equal(ok('service.name', bad), false, JSON.stringify(bad));
    assert.equal(ok('service.home', 'http://home.example.com/path?q=1'), true);
    for (const bad of ['https://a@b.example.com/', 'https://x.example.com/"onload', 'https://x.example.com/<script>',
      'https://x.example.com/a b', 'https://x.example.com\\a', 'javascript:alert(1)', 'ftp://x.example.com', 'https://']) {
      assert.equal(ok('service.home', bad), false, bad);
    }
    for (const key of ['service.eventTypes', 'service.assets.definitions']) {
      assert.equal(ok(key, 'https://x.example.com/index.json'), true, key);
      assert.equal(ok(key, 'http://x.example.com/index.json'), false, key + ' is https only');
      assert.equal(SCHEMA[key].stepUp, true, key + ' needs the step-up');
    }
  });

  it('[PLCS6] value schemas are bounded and closed, but the opaque secrets named here (sealed, with a value check of their own)', () => {
    // Opaque by nature (the OAuth extension's own contract): an open object, bounded by its value check (size, depth, member names).
    const OPAQUE_SECRETS = ['oauth.extensionOptions'];
    for (const [key, def] of Object.entries(SCHEMA)) {
      if (OPAQUE_SECRETS.includes(key)) {
        assert.ok(def.secret === true || (def.secret != null && typeof def.secret === 'object'), key + ' is a secret');
        assert.equal(typeof def.valueCheck, 'function', key + ' has a value check');
        continue;
      }
      assert.deepEqual(boundedSchemaProblems(def.schema), [], 'schema of ' + key);
    }
    // the check itself
    assert.deepEqual(boundedSchemaProblems({ type: 'string', maxLength: 80 }), []);
    assert.deepEqual(boundedSchemaProblems({ type: 'integer', minimum: 1, maximum: 9 }), []);
    assert.deepEqual(boundedSchemaProblems({ enum: ['a', 'b'] }), []);
    assert.deepEqual(boundedSchemaProblems({ type: 'array', maxItems: 5, items: { type: 'string', maxLength: 10 } }), []);
    assert.deepEqual(boundedSchemaProblems({ type: 'object', additionalProperties: false, properties: { a: { type: 'boolean' } } }), []);
    assert.equal(boundedSchemaProblems({ type: 'string' }).length, 1, 'string without maxLength');
    assert.equal(boundedSchemaProblems({ type: 'array', items: { type: 'string', maxLength: 3 } }).length, 1, 'array without maxItems');
    assert.equal(boundedSchemaProblems({ type: 'array', maxItems: 3 }).length, 1, 'array without items');
    assert.equal(boundedSchemaProblems({ type: 'object', properties: {} }).length, 1, 'open object');
    assert.equal(boundedSchemaProblems({ type: 'object', additionalProperties: false, properties: { constructor: { type: 'boolean' } } }).length, 1);
    assert.equal(boundedSchemaProblems({}).length, 1, 'no type');
    assert.equal(boundedSchemaProblems({ type: ['string', 'object'], maxLength: 3 }).length, 1, 'an object branch must be closed too');
  });

  it('[PLCS15] crossCheck: a write is refused on the problems its value adds, not on those the configuration already has; the candidate reader', async () => {
    const pc = require('business/src/platformConfig/index.ts');
    const tree = { portal: { spaces: ['admin'], url: 'not a url' }, other: 1 };
    const reader = { get: (p) => p.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree) };
    const candidate = pc.withCandidate(reader, 'portal.spaces', ['developer']);
    assert.deepEqual(candidate.get('portal:spaces'), ['developer']);
    assert.deepEqual(candidate.get('portal'), { spaces: ['developer'], url: 'not a url' });
    assert.equal(tree.portal.spaces[0], 'admin', 'the configuration is not changed');
    assert.equal(candidate.get('other'), 1);
    assert.equal(pc.withCandidate(reader, 'portal.modules.order', ['a']).get('portal:modules:order:0'), 'a');
    assert.deepEqual(pc.withCandidate(reader, 'portal.modules.order', ['a']).get('portal:modules'), { order: ['a'] });
    // The configuration's own problem (portal.url) is not the write's.
    assert.ok(require('business/src/admin/config.ts').describeAdminConfig(reader).problems.length > 0);
    assert.deepEqual(await pc.crossCheckProblems(reader, 'portal.spaces', ['developer']), []);
    assert.deepEqual(await pc.crossCheckProblems(reader, 'service.name', 'x'), [], 'a key without crossCheck');
    // A value the area refuses (the schema would refuse it first on a real write).
    assert.equal((await pc.crossCheckProblems(reader, 'portal.spaces', [])).length, 1);
    for (const key of ['portal.spaces', 'portal.modules.disabled', 'portal.modules.order']) assert.equal(typeof SCHEMA[key].crossCheck, 'function', key);
  });

  it('[PLCS16] the keys required at boot are schema keys the boot checks require (config-validation)', () => {
    const { BOOT_REQUIRED_KEYS } = require('business/src/platformConfig/schema.ts');
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(require.resolve('business/package.json'), '../../..');
    const text = fs.readFileSync(path.join(root, 'config/plugins/config-validation.js'), 'utf8');
    const fields = JSON.parse(/REQUIRED_SERVICE_FIELDS = (\[[^\]]*\])/.exec(text)[1].replace(/'/g, '"'));
    const required = fields.map((f) => 'service.' + f).filter((k) => Object.prototype.hasOwnProperty.call(SCHEMA, k)).sort();
    // And the feature-gated ones (REQUIRED_WHEN).
    const gated = [...text.slice(text.indexOf('const REQUIRED_WHEN = ['), text.indexOf('function isNonEmptyString')).matchAll(/path: '([^']+)'/g)].map((m) => m[1].split(':').join('.'));
    assert.ok(gated.includes('auth.adminAccessKey'), 'the table is found');
    required.push(...gated.filter((k) => Object.prototype.hasOwnProperty.call(SCHEMA, k)));
    // And the trusted applications, required by a check of their own.
    assert.ok(/function checkTrustedApps[\s\S]{0,600}config\.get\('auth:trustedApps'\)/.test(text), 'the trusted applications are required at boot');
    required.push('auth.trustedApps');
    assert.deepEqual([...BOOT_REQUIRED_KEYS].sort(), required.sort());
  });

  it('[PLCS17] hostings: one object row, owner-only, step-up, live, replacing the files\' value; the values it accepts and refuses', () => {
    const pc = require('business/src/platformConfig/index.ts');
    const def = SCHEMA.hostings;
    assert.deepEqual({ appliesAt: def.appliesAt, sensitive: def.sensitive, stepUp: def.stepUp, ownerOnly: def.ownerOnly, capability: def.capability, replaces: def.replaces },
      { appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', replaces: true });
    assert.deepEqual(Object.keys(SCHEMA).filter((k) => SCHEMA[k].replaces === true).sort(), ['hostings', 'oauth.extensionOptions', 'oauth.signingKeys', 'services.mfa.methods.sms.endpoints'],
      'the keys that replace the files\' value whole');
    assert.equal(NOT_IN_STORE['hostings.**'].startsWith('held by the object key in the schema (hostings)'), true);
    const region = (zones) => ({ name: 'Europe', localizedName: { fr: 'Europe', 'de-CH': 'Europa' }, zones });
    const zone = (hostings) => ({ name: 'Zone', hostings });
    const ok = {
      regions: {
        eu: region({ 'eu-1': zone({ 'aws.eu_1-a': { name: 'AWS', description: 'Frankfurt', localizedDescription: { fr: 'Francfort' }, url: 'https://eu.example.com/', available: true, availableCore: '' } }) }),
        us: region({ 'us-1': zone({}) }),
        empty: { zones: {} }
      }
    };
    assert.equal(pc.valueErrors('hostings', ok), null, JSON.stringify(pc.valueErrors('hostings', ok)));
    const many = (n, make) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['k' + i, make(i)]));
    assert.equal(pc.valueErrors('hostings', { regions: many(32, () => ({ zones: {} })) }), null, '32 regions');
    const refused = {
      'no regions': {},
      'empty regions': { regions: {} },
      'unknown field': { regions: { eu: { zones: {}, extra: 1 } } },
      'zone without hostings': { regions: { eu: { zones: { z: {} } } } },
      'unknown hosting field': { regions: { eu: { zones: { z: { hostings: { h: { ip: '1.2.3.4' } } } } } } },
      'bad region key': { regions: { 'e u': { zones: {} } } },
      'key starting with a dot': { regions: { '.eu': { zones: {} } } },
      'key too long': { regions: { ['a'.repeat(65)]: { zones: {} } } },
      '33 regions': { regions: many(33, () => ({ zones: {} })) },
      '33 hostings': { regions: { eu: { zones: { z: { hostings: many(33, () => ({})) } } } } },
      'control character': { regions: { eu: { name: 'a\nb', zones: {} } } },
      'bad language': { regions: { eu: { localizedName: { FR: 'x' }, zones: {} } } },
      'bad url': { regions: { eu: { zones: { z: { hostings: { h: { url: 'javascript:alert(1)' } } } } } } },
      'duplicate zone key': { regions: { eu: { zones: { z: zone({}) } }, us: { zones: { z: zone({}) } } } },
      'duplicate hosting key': { regions: { eu: { zones: { z1: zone({ h: {} }), z2: zone({ h: {} }) } } } },
      'not an object': 'eu'
    };
    for (const [why, value] of Object.entries(refused)) assert.notEqual(pc.valueErrors('hostings', value), null, why);
    assert.match(pc.valueErrors('hostings', refused['duplicate zone key'])[0].message, /zone key 'z'/);
  });

  it('[PLCS18] the in-use guard of the hostings hierarchy: cores and grants it would orphan; OAuth region lists naming a dropped region', () => {
    const g = require('business/src/platformConfig/hostingsGuard.ts');
    const H = (tree) => ({ regions: Object.fromEntries(Object.entries(tree).map(([r, zones]) => [r, { zones: Object.fromEntries(Object.entries(zones).map(([z, hs]) => [z, { hostings: Object.fromEntries(hs.map((h) => [h, {}])) }])) }])) });
    const before = H({ eu: { 'eu-1': ['default', 'h1'] }, us: { 'us-1': ['h2'] } });
    const cores = [{ id: 'a', hosting: 'default' }, { id: 'b', hosting: 'h1' }, { id: 'c', hosting: 'h2' }, { id: 'd', hosting: 'outside' }];
    const grants = [
      { userId: 'u1', role: 'operator', scope: 'region:us' },
      { userId: 'u2', role: 'operator', scope: 'zone:us-1' },
      { userId: 'u3', role: 'operator', scope: 'hosting:h2' },
      { userId: 'u4', role: 'operator', scope: 'platform' },
      { userId: 'u5', role: 'operator', scope: 'core:c' },
      { userId: 'u6', role: 'operator', scope: 'region:gone-already' }
    ];
    const ids = ['a', 'b', 'c', 'd'];
    // Dropping region us: core c and the three grants naming it; core d was already outside, the orphan grant too.
    const dropped = g.hostingsInUse(before, H({ eu: { 'eu-1': ['default', 'h1'] } }), cores, grants, ids);
    assert.deepEqual(dropped.cores, [{ id: 'c', hosting: 'h2' }]);
    assert.deepEqual(dropped.grants.map((x) => x.scope), ['region:us', 'zone:us-1', 'hosting:h2']);
    assert.match(g.inUseMessage(dropped), /1 core\(s\).*3 active administrator grant\(s\)/);
    // Moving h2 to another zone of region us: only the zone grant.
    const moved = g.hostingsInUse(before, H({ eu: { 'eu-1': ['default', 'h1'] }, us: { 'us-2': ['h2'] } }), cores, grants, ids);
    assert.deepEqual(moved, { cores: [], grants: [{ userId: 'u2', role: 'operator', scope: 'zone:us-1' }] });
    // No hierarchy after (the row removed, files without one): no core counted, the scoped grants are.
    const none = g.hostingsInUse(before, null, cores, grants, ids);
    assert.deepEqual(none.cores, []);
    assert.equal(none.grants.length, 3);
    // A first hierarchy: every core's hosting, `default` included, and `hosting:default`.
    const first = g.hostingsInUse(null, H({ eu: { 'eu-1': ['h1'] } }), cores, [{ userId: 'u7', role: 'operator', scope: 'hosting:default' }], ids);
    assert.deepEqual(first.cores.map((c) => c.id), ['a', 'c', 'd']);
    assert.deepEqual(first.grants.map((x) => x.scope), ['hosting:default']);
    assert.equal(g.inUseMessage(g.hostingsInUse(before, before, cores, grants, ids)), null, 'no change, nothing in use');
    // The first row (a seed of this core's files): judged against every core, whatever `before` (those files) says.
    const seeded = g.hostingsInUse(before, before, cores, [...grants, { userId: 'u7', role: 'operator', scope: 'hosting:default' }], ids, { firstRow: true });
    assert.deepEqual(seeded.cores, [{ id: 'd', hosting: 'outside' }], 'a core the files leave out');
    assert.deepEqual(seeded.grants, [], 'grants the files know and hosting:default stay placed');
    // Files without `default`: a hosting:default grant counts only for the first row (it holds without any hierarchy).
    const filesNoDefault = H({ eu: { 'eu-1': ['h1'] } });
    const defaultGrant = [{ userId: 'u7', role: 'operator', scope: 'hosting:default' }];
    assert.deepEqual(g.hostingsInUse(filesNoDefault, filesNoDefault, [], defaultGrant, ids).grants, []);
    assert.deepEqual(g.hostingsInUse(filesNoDefault, filesNoDefault, [], defaultGrant, ids, { firstRow: true }).grants.map((x) => x.scope), ['hosting:default']);
    assert.equal(g.hostingKeyOfRow({ hosting: '' }), 'default');
    // The warning of OAuth clients and publishers: their region lists naming a dropped region.
    assert.deepEqual(g.droppedRegions(before, H({ eu: { 'eu-1': [] } })), ['us']);
    assert.deepEqual(g.droppedRegions(before, null), ['eu', 'us']);
    assert.equal(g.namingDropped([['us'], ['eu', 'us'], ['eu'], [], null, undefined], ['us']), 2);
    assert.equal(g.namingDropped([['us']], []), 0);
  });

  it('[PLCS4] key names: dots, letters, digits and dashes only', () => {
    for (const ok of ['service.name', 'user-account.delete', 'a', 'oauth.clientRegistration.mode']) assert.equal(isValidKeyName(ok), true, ok);
    for (const bad of ['', 'a..b', '.a', 'a.', 'a_b', 'a%b', 'a:b', 'a/b', '1a', 'a.1b', 'x'.repeat(201), null, 3]) assert.equal(isValidKeyName(bad), false, String(bad));
  });
});
