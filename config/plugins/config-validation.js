/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Plugin to run at the end of the config loading.
 * Should validate (or not) the configuration and display appropriate messages
 */

const fs = require('node:fs');
const path = require('node:path');
const { getLogger } = require('@pryv/boiler');
let logger; // initalized at load();

// Fields that MUST be populated in `service:` before the process can start.
// Matches the schema in components/api-server/src/schema/service-info.js —
// `api`, `access`, `register` are auto-populated by the public-url plugin.
//
const REQUIRED_SERVICE_FIELDS = ['name', 'serial', 'home', 'support', 'terms', 'eventTypes'];

// Feature-gated required keys. Each entry: when `when(config)` returns
// truthy, `config.get(path)` must return a non-empty, non-sentinel value
// at boot. Caught here, the missing key fails the boot — strictly better
// than the same key being missing at request time and silently degrading
// downstream (PR 71 root cause: `auth.passwordResetPageURL` missing →
// password-reset email rendered with empty href).
//
// The existing `checkIncompleteFields` walker covers `REPLACE` sentinels
// and unresolved `${VAR}` env placeholders on values that ARE present in
// the tree. REQUIRED_WHEN adds detection for keys that are simply absent
// (no entry to descend into) when the feature gating says they ought to
// be there.
const STATE_KEY_HINT = 'set it on this core to a random value of at least 32 characters (e.g. `openssl rand -base64 32`)';
const REQUIRED_WHEN = [
  // Required while the password-reset mail is switched on
  // (`services.email.enabled` and `services.email.sendResetPassword`), with
  // the same predicate as the send site, so the boot check tracks the runtime.
  {
    path: 'auth:passwordResetPageURL',
    when: c => {
      const { isMailKindSwitchedOnInConfig } = require('../../components/business/src/emails/mailCapability.ts');
      return isMailKindSwitchedOnInConfig(c, 'resetPassword');
    }
  },
  // `auth.emailVerificationPageURL` backs the verify-email link.
  //
  // Required only when the operator turned the sub-feature on explicitly.
  // The shipped default is ON; a default-on deployment that never set the
  // page URL must keep booting: the feature degrades to off with a boot
  // warning (see collectWarnings) instead of refusing the boot on upgrade.
  {
    path: 'auth:emailVerificationPageURL',
    when: c => {
      const { describeVerificationMail } = require('../../components/business/src/emails/mailCapability.ts');
      const status = describeVerificationMail(c);
      if (status.reason === 'disabled') return false;
      return status.explicit;
    }
  },
  // Admin keys & secrets — always required at boot. Multi-core bootstrap
  // already enforces `filesReadTokenSecret` via REQUIRED_AUTH_SECRETS;
  // single-core deploys had no equivalent guard until now.
  { path: 'auth:adminAccessKey', when: () => true },
  { path: 'auth:filesReadTokenSecret', when: () => true },
  // LetsEncrypt at-rest secrets — required only when the feature is on.
  { path: 'letsEncrypt:atRestKey', when: c => c.get('letsEncrypt:enabled') === true },
  // PlatformDB PII pepper — required when PII is hashed (the shipped default).
  // Platform defers a missing key to the first PII operation so CLI tools that
  // never touch PII can start; a server would then boot and refuse every
  // registration. The gate mirrors Platform's own resolution (unset = cleartext).
  {
    path: 'platform:piiHmacKey',
    when: c => (c.get('platform:piiMode') || 'cleartext') === 'hashed',
    // Platform only accepts a string; anything else is deferred like a missing key.
    isMissing: v => typeof v !== 'string' || isMissingOrSentinel(v),
    hint: 'set it to base64 of 32 random bytes (`node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"`), ' +
      'the same value on every core (or env var `platform__piiHmacKey`), or set platform.piiMode: cleartext'
  },
  // `sso.landingPageURL` receives the one-time sign-in handoff after a
  // successful third-party (OIDC) login — required once SSO is enabled with at
  // least one provider, else the callback has nowhere to hand off. (Structural
  // per-provider validation is in checkSsoConfig below.)
  {
    path: 'sso:landingPageURL',
    when: c => {
      if (c.get('sso:enabled') !== true) return false;
      const providers = c.get('sso:providers');
      return providers != null && typeof providers === 'object' && Object.keys(providers).length > 0;
    }
  },
  // State keys: per-core secrets signing the browser round-trips, used for
  // nothing else and never replaced by another key. The OAuth consent state is
  // signed whenever a consent page is configured; the sign-in state cookie
  // whenever third-party sign-in is on.
  {
    path: 'oauth:stateKey',
    when: c => isNonEmptyString(c.get('oauth:consentUrl')),
    isMissing: v => typeof v !== 'string' || isMissingOrSentinel(v),
    hint: STATE_KEY_HINT + ' (it signs the consent-flow state), or leave oauth.consentUrl empty to turn the authorization flow off.'
  },
  {
    path: 'sso:stateKey',
    when: c => c.get('sso:enabled') === true,
    isMissing: v => typeof v !== 'string' || isMissingOrSentinel(v),
    hint: STATE_KEY_HINT + ' (it signs the sign-in state cookie), or set sso.enabled: false.'
  }
];

function isNonEmptyString (value) {
  return typeof value === 'string' && value.length > 0;
}

// A value is treated as "missing / unset" if it would render the feature
// non-functional. Includes `null`/`undefined`, empty strings, and the two
// sentinels (`REPLACE …`, `${VAR}`) — the sentinels are also caught by
// `checkIncompleteFields` but a redundant problem with a clearer message
// is strictly better operator UX than a single generic one.
function isMissingOrSentinel (value) {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (value.includes('REPLACE')) return true;
  if (/\$\{[A-Z_][A-Z0-9_]*\}/.test(value)) return true;
  return false;
}

/**
 * `defer` (optional, see business/src/platformConfig/deferred.ts): called for
 * a required value of a key the platform store may hold that has no value at
 * all here; when it answers true the requirement waits for the store's load.
 * `watch` (optional, deferred.ts `cacheWatcher`): called for a required value
 * that is present; one the boot cache gave is checked again after the load.
 */
function checkRequiredWhen (config, problems, defer, watch) {
  for (const { path, when, isMissing, hint } of REQUIRED_WHEN) {
    if (!when(config)) continue;
    const value = config.get(path);
    const message = `required configuration key '${path}' is missing or unset — required for this deployment's feature set.` +
      (hint ? ' ' + hint : '');
    const recheck = (c) => when(c) && (isMissing || isMissingOrSentinel)(c.get(path)) ? message : null;
    if ((isMissing || isMissingOrSentinel)(value)) {
      if (defer != null && (value == null || value === '') && defer(path.split(':').join('.'), message, recheck)) continue;
      problems.push({
        message,
        path: path.split(':'),
        payload: { path, presentButEmpty: value === '' || (typeof value === 'string' && (value.includes('REPLACE') || /\$\{[A-Z_][A-Z0-9_]*\}/.test(value))) }
      });
      continue;
    }
    if (watch != null) watch(path.split(':').join('.'), message, recheck);
    if (SECRET_PATHS.includes(path)) {
      const reason = weakSecretReason(value, { production: process.env.NODE_ENV === 'production' });
      if (reason != null) {
        problems.push({
          message: `secret '${path}' ${reason}: ` +
            (hint || 'set a long random value of your own (e.g. `openssl rand -hex 32`).'),
          path: path.split(':'),
          payload: { path, weakSecret: true }
        });
      }
    }
  }
}

// Secrets that grant platform-wide powers. A value shipped as a placeholder in
// a config file (or a common stand-in) is as good as public, so it never boots;
// in production a short value, or one published for development and tests, is
// refused too.
// `letsEncrypt:atRestKey` is checked while Let's Encrypt is on (its REQUIRED_WHEN):
// not in OPTIONAL_SECRET_PATHS, the shipped default is a placeholder the core
// boots with while it is off. `accountErasure:ledger:hmacKey` is in neither: its
// shape check requires base64 of 32 bytes, stricter than this rule.
const SECRET_PATHS = ['auth:adminAccessKey', 'auth:filesReadTokenSecret', 'platform:piiHmacKey', 'oauth:stateKey', 'sso:stateKey',
  'letsEncrypt:atRestKey'];
const { weakSecretReason, MIN_SECRET_LENGTH } = require('../../components/business/src/secretValues.ts');

// Secrets that may be left empty while their feature is off (REQUIRED_WHEN
// makes them required once it is on) but, once set, are held to the same rule
// as the required ones.
const OPTIONAL_SECRET_PATHS = ['oauth:stateKey', 'sso:stateKey', 'auth:accessTokensKey', 'cluster:peerKey',
  'storages:engines:rqlite:auth:password', 'letsEncrypt:atRestKeyPrevious'];

/**
 * An optional secret that is set must be a real secret: a placeholder, an
 * unexpanded `${…}` reference or (in production) a short or published value
 * refuses the boot, as for the required secrets. A path whose REQUIRED_WHEN
 * condition holds is left to `checkRequiredWhen` (one problem, not two).
 */
function checkOptionalSecrets (config, problems) {
  for (const path of OPTIONAL_SECRET_PATHS) {
    if (REQUIRED_WHEN.some(r => r.path === path && r.when(config))) continue;
    const value = config.get(path);
    if (value == null || value === '') continue;
    let reason;
    if (typeof value !== 'string') reason = 'must be a string';
    else if (isMissingOrSentinel(value)) reason = 'is a placeholder value';
    else reason = weakSecretReason(value, { production: process.env.NODE_ENV === 'production' });
    if (reason != null) {
      problems.push({
        message: `secret '${path}' ${reason}: set a long random value of your own (e.g. \`openssl rand -base64 32\`), or leave it empty.`,
        path: path.split(':'),
        payload: { path, weakSecret: true }
      });
    }
  }
}

// `auth.keyRoot`, the root of the derived keys: a real secret, used for nothing
// else. Unset (the legacy derivation from the admin key) is a problem too: a
// core without it does not start (KEY_ROOT_MANDATORY_FROM).
function checkKeyRoot (config, problems) {
  const { describeKeyRoot } = require('../../components/business/src/keys/keyRoot.ts');
  for (const message of describeKeyRoot(config, { production: process.env.NODE_ENV === 'production' }).problems) {
    problems.push({ message, path: ['auth', 'keyRoot'], payload: { path: 'auth:keyRoot' } });
  }
  // The `...Previous` key of a purpose whose stored envelopes are moved (`bin/keys.js rekey-envelopes`).
  const { envelopeKeyProblems } = require('../../components/business/src/keys/envelopeKeys.ts');
  for (const { setting, message } of envelopeKeyProblems(config)) {
    problems.push({ message, path: setting.split('.'), payload: { path: setting.replace(/\./g, ':') } });
  }
  // `letsEncrypt.atRestKeyPrevious`, the former at-rest key during its rotation: base64 of 32 bytes, not the key in effect.
  const { atRestKeyPreviousProblems } = require('../../components/business/src/acme/atRestKeys.ts');
  for (const message of atRestKeyPreviousProblems((key) => config.get(key))) {
    problems.push({ message, path: ['letsEncrypt', 'atRestKeyPrevious'], payload: { path: 'letsEncrypt:atRestKeyPrevious' } });
  }
  // `core.secretsKey`, the key of this core's own secrets in the platform store: when set, a real secret.
  const { describeCoreSecretsKey } = require('../../components/business/src/platformConfig/secrets.ts');
  for (const message of describeCoreSecretsKey(config, { production: process.env.NODE_ENV === 'production' }).problems) {
    problems.push({ message, path: ['core', 'secretsKey'], payload: { path: 'core:secretsKey' } });
  }
}

// The tests the boot checks use for a missing service field and a missing
// `auth.trustedApps` (shared with `bootRequiredValues`).
const serviceFieldMissing = (v) => !v;
const trustedAppsMissing = (v) => typeof v !== 'string' || v.trim() === '';

/**
 * The keys of `BOOT_REQUIRED_KEYS` (business/src/platformConfig/schema.ts)
 * the boot checks require a value for under `config`, each with the test
 * those checks use for a missing value: the service fields and
 * `auth.trustedApps` always, the pages of the mails while those mails are on
 * (REQUIRED_WHEN, the same predicates). A key of that list these checks do
 * not know is reported as always required, with the generic test. Read by
 * `bin/bootstrap.js new-core` (business/src/platformConfig/joinRequirements.ts)
 * so that what it asks of the platform store cannot differ from what a
 * joining core's boot asks.
 */
function bootRequiredValues (config) {
  const { BOOT_REQUIRED_KEYS } = require('../../components/business/src/platformConfig/schema.ts');
  const out = [];
  for (const key of BOOT_REQUIRED_KEYS) {
    if (key.startsWith('service.') && REQUIRED_SERVICE_FIELDS.includes(key.slice('service.'.length))) {
      out.push({ key, isMissing: serviceFieldMissing });
      continue;
    }
    if (key === 'auth.trustedApps') {
      out.push({ key, isMissing: trustedAppsMissing });
      continue;
    }
    const rule = REQUIRED_WHEN.find((r) => r.path === key.split('.').join(':'));
    if (rule == null) out.push({ key, isMissing: isMissingOrSentinel });
    else if (rule.when(config)) out.push({ key, isMissing: rule.isMissing || isMissingOrSentinel });
  }
  return out;
}

// `auth.trustedApps` gates the browser login and password-reset flows. Absent,
// every such call would fail at request time; a malformed entry would be
// silently skipped. Both refuse the boot instead.
function checkTrustedApps (config, problems, defer, watch) {
  const { parseTrustedApps } = require('../../components/business/src/auth/trustedApps.ts');
  const value = config.get('auth:trustedApps');
  const message = "required configuration key 'auth:trustedApps' is missing or empty: list the origins of your auth UI and apps, e.g. '*@https://account.example.com'.";
  const missing = trustedAppsMissing;
  const recheck = (c) => missing(c.get('auth:trustedApps')) ? message : null;
  if (missing(value)) {
    if (defer != null && (value == null || value === '') && defer('auth.trustedApps', message, recheck)) return;
    problems.push({
      message,
      path: ['auth', 'trustedApps'],
      payload: { path: 'auth:trustedApps' }
    });
    return;
  }
  if (watch != null) watch('auth.trustedApps', message, recheck);
  for (const error of parseTrustedApps(value).errors) {
    problems.push({
      message: `'auth:trustedApps' entry is invalid: ${error}`,
      path: ['auth', 'trustedApps'],
      payload: { path: 'auth:trustedApps' }
    });
  }
}

// `access.returnOrigins` binds app ids to the origins their access requests
// may return to. Optional, but a malformed entry would silently leave an app
// unbound: refuse the boot instead.
function checkReturnOrigins (config, problems) {
  const { describeReturnOrigins } = require('../../components/business/src/auth/returnOrigins.ts');
  for (const message of describeReturnOrigins(config.get('access:returnOrigins')).problems) {
    problems.push({
      message,
      path: ['access', 'returnOrigins'],
      payload: { path: 'access:returnOrigins' }
    });
  }
}

// Enum-style validation for `audit:onUserDelete` mode + gate for
// `pseudonymise`, which is not implemented. Lives alongside REQUIRED_WHEN
// so future enum-style gates land in the same shape.
const AUDIT_ON_USER_DELETE_MODES = ['erase', 'keep', 'pseudonymise'];

/**
 * `audit.platformTrail.filter` (which calls without an account the platform
 * trail keeps; default: the administration acts) has the shape of the other
 * audit filters.
 */
function checkPlatformTrailFilter (config, problems) {
  const value = config.get('audit:platformTrail:filter');
  if (value == null) return;
  try {
    require('../../components/audit/src/validation.ts').filter(value);
  } catch (err) {
    problems.push({
      message: "'audit:platformTrail:filter' must be { methods: { include: [...], exclude: [...] } } of method ids, groups such as \"system.all\", \"admin-acts\" or \"all\": " + String(err.message).split('\n')[0],
      path: ['audit', 'platformTrail', 'filter'],
      payload: { value }
    });
  }
}

/**
 * `audit.platformTrail.retentionDays`: null (kept) or a whole number of days
 * from 30 to 36500. 0 is refused (null is the only spelling of "keep"), and
 * the floor stops a typo from emptying the trail at the next pass.
 * `audit.platformTrail.pruneOnlyExported`: true or false.
 */
function checkPlatformTrailRetention (config, problems) {
  const { describePlatformTrailRetention } = require('../../components/audit/src/platformTrailRetention.ts');
  for (const p of describePlatformTrailRetention(config).problems) {
    problems.push({ message: p.message, path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

/**
 * `audit.accountTrails.retentionDays`: null (kept) or a whole number of days
 * from 30 to 36500, the bounds of the platform trail's retention. 0 is
 * refused (null is the only spelling of "keep").
 */
function checkAccountTrailsRetention (config, problems) {
  const { describeAccountTrailsRetention } = require('../../components/audit/src/accountTrailsRetention.ts');
  for (const p of describeAccountTrailsRetention(config).problems) {
    problems.push({ message: p.message, path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

/**
 * `versioning.deletionRecords.retentionDays`: a number of days from 0 (never
 * purge) to 36500. Refused at boot rather than skipped by the purge: a
 * retention the operator set must not be silently dropped.
 */
function checkEventDeletionRecordsRetention (config, problems) {
  const { eventDeletionRetentionProblems } = require('../../components/business/src/events/deletionRecordsPurge.ts');
  for (const p of eventDeletionRetentionProblems(config)) {
    problems.push({ message: p.message, path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

/**
 * `audit.chain.active`: true or false (absent reads as false). A value of
 * another type is refused rather than read as a truthy or falsy setting: the
 * operator must know whether the trail is chained.
 * `audit.chain.checkpoint.*`: the periods in range; the key file readable and
 * an Ed25519 private key (never echoed), matching `keyId` when set; no
 * anchor without a key file (only signed checkpoints are anchored). The
 * warnings (a key file other users can read) are logged by the audit at its
 * start and printed by bin/check-config.js.
 */
function checkAuditChain (config, problems) {
  const { describeAuditChainConfig } = require('../../components/audit/src/auditCheckpoints.ts');
  for (const p of describeAuditChainConfig(config).problems) {
    // The value of the key file, the key id and the anchor command are not echoed.
    const echo = p.path.join('.') === 'audit.chain.active' || /every(Rows|Seconds)$/.test(p.path[p.path.length - 1]);
    problems.push({ message: p.message, path: p.path, payload: echo ? { value: config.get(p.path.join(':')) } : {} });
  }
}

function checkAuditOnUserDeleteMode (config, problems) {
  const value = config.get('audit:onUserDelete');
  if (value == null) return; // default 'erase' wired in default-config.yml — absence here means override removed it, treat as 'erase'
  if (!AUDIT_ON_USER_DELETE_MODES.includes(value)) {
    problems.push({
      message: `'audit:onUserDelete' must be one of: ${AUDIT_ON_USER_DELETE_MODES.join(', ')}. Got: ${JSON.stringify(value)}.`,
      path: ['audit', 'onUserDelete'],
      payload: { value, allowed: AUDIT_ON_USER_DELETE_MODES }
    });
    return;
  }
  if (value === 'pseudonymise') {
    problems.push({
      message: "'audit:onUserDelete: pseudonymise' is not implemented: the audit of a deleted account cannot be pseudonymised yet. Use 'erase' (default) or 'keep'.",
      path: ['audit', 'onUserDelete'],
      payload: { value: 'pseudonymise', implemented: false }
    });
  }
}

// PostgreSQL platform storage is a single-core, dnsLess-only option (the
// "diskless" deployment shape: platform data lives in the same PG instance
// as user data, no rqlite process / data dir). PostgreSQL is not replicated
// across cores, so any multi-core signal alongside it would silently break
// cross-core registration uniqueness — refuse the boot instead, naming the
// migration path back to rqlite.
function checkPlatformEngineTopology (config, problems) {
  if (config.get('storages:platform:engine') !== 'postgresql') return;
  const refuse = (message, payload) => problems.push({
    message, path: ['storages', 'platform', 'engine'], payload
  });
  if (config.get('dnsLess:isActive') !== true) {
    refuse("'storages.platform.engine: postgresql' is single-core only and requires 'dnsLess.isActive: true'. Multi-core / dns-active deployments must keep 'storages.platform.engine: rqlite' (migrate platform data with `node bin/migrate-platform.js` before switching).",
      { 'dnsLess.isActive': config.get('dnsLess:isActive') });
  }
  if (config.get('dns:active') === true) {
    refuse("'storages.platform.engine: postgresql' cannot run with the embedded DNS ('dns.active: true') — that topology implies per-user subdomains / multi-core and requires the rqlite platform engine.",
      { 'dns.active': true });
  }
  if (config.get('storages:base:engine') !== 'postgresql') {
    refuse(`'storages.platform.engine: postgresql' requires 'storages.base.engine: postgresql' (full PG mode) — got '${config.get('storages:base:engine')}'.`,
      { 'storages.base.engine': config.get('storages:base:engine') });
  }
  if (config.get('cluster:discoveryEnabled') === true) {
    refuse("'storages.platform.engine: postgresql' cannot run with 'cluster.discoveryEnabled: true' (multi-core rqlite discovery). Keep the rqlite platform engine for multi-core deployments.",
      { 'cluster.discoveryEnabled': true });
  }
}

// The PostgreSQL series engine runs on the base engine's PostgreSQL
// connection, which the storage layer opens only when the base engine is
// PostgreSQL. With a SQLite base the server would boot and fail every series
// read and write (and the series step of account deletion). The PostgreSQL
// audit and file engines open their own pool, so they work with any base.
// The series engine defaults to postgresql: a config that switches only the
// base engine to SQLite lands here too.
function checkSeriesEngineDependency (config, problems) {
  const seriesEngine = config.get('storages:series:engine');
  const baseEngine = config.get('storages:base:engine');
  if (seriesEngine !== 'postgresql' || baseEngine === 'postgresql') return;
  problems.push({
    message: `'storages.series.engine: postgresql' requires 'storages.base.engine: postgresql' (the PostgreSQL series engine uses the base storage connection), got '${baseEngine}'. With a SQLite base, set 'storages.series.engine: sqlite' or 'influxdb' (the series engine defaults to postgresql).`,
    path: ['storages', 'series', 'engine'],
    payload: { 'storages.series.engine': seriesEngine, 'storages.base.engine': baseEngine }
  });
}

// Conflicting DNS-topology flags. `dns.active: true` runs the embedded DNS
// and advertises per-user-subdomain URLs (service/info `api`, reserved
// `reg.<domain>` register URL, …), but `dnsLess.isActive` — which defaults
// to TRUE — gates the express-side subdomain routing (username hoist +
// reg/access/mfa path mapping). Both on at once means DNS resolves names
// whose requests the API then misroutes path-style: `reg.<domain>/…`
// answers "Unknown user reg" and `https://<user>.<domain>/events` breaks.
// Fail the boot with the one-line fix instead.
function checkDnsTopologyConsistency (config, problems) {
  if (config.get('dns:active') === true && config.get('dnsLess:isActive') === true) {
    problems.push({
      message: "conflicting DNS topology — 'dns.active: true' (per-user subdomains) requires 'dnsLess.isActive: false', but it is true (the default). Add `dnsLess:\\n  isActive: false` to your config.",
      path: ['dnsLess', 'isActive'],
      payload: { 'dns.active': true, 'dnsLess.isActive': true }
    });
  }
}

// `dns.domain` set with no `dnsLess.isActive` (whatever `core.url` is): the
// core-identity and public-url plugins, which run before default-config.yml is
// loaded, read that as a multi-core core under the domain, while the shipped
// default `dnsLess.isActive: true` makes it route path-style (see
// dnsLessUnsetProblem in config/plugins/core-identity.js). Judged on the
// operator's layers, as the plugin sees them.
function checkDnsLessExplicit (config, problems) {
  const { dnsLessUnsetProblem } = require('./core-identity.js');
  const message = dnsLessUnsetProblem(operatorLayersGet(config));
  if (message == null) return;
  problems.push({
    message,
    path: ['dnsLess', 'isActive'],
    payload: { 'dns.domain': config.get('dns:domain') }
  });
}

// Scopes that are not the operator's: 'memory' holds what boot plugins
// derived, 'default-file' and 'defaults' what ships. This is a deny-list:
// every other scope counts as the operator's, the shipped extras included
// ('serviceInfo', 'default-paths', 'default-audit-path'), so an extra must
// never carry 'dns' or 'dnsLess' keys.
const NON_OPERATOR_SCOPES = new Set(['memory', 'default-file', 'defaults']);

/**
 * A `get` over the operator's layers only, highest first (scalar keys).
 * A config without scopes (unit-test fakes) is read as it is.
 */
function operatorLayersGet (config) {
  const stores = config.store?.stores;
  if (stores == null) return (key) => config.get(key);
  return (key) => {
    for (const [scope, store] of Object.entries(stores)) {
      if (NON_OPERATOR_SCOPES.has(scope)) continue;
      const value = store.get(key);
      if (typeof value !== 'undefined') return value;
    }
    return undefined;
  };
}

// Structural validation for the third-party sign-in (OIDC relying party)
// block, while `sso.enabled` is true: components/sso/src/configCheck.ts,
// shared with bin/check-config.js and the cross-check of the `sso.*` rows of a
// core in the platform store (single-core / dnsLess only, shared secrets on,
// an https callback base, no fragment in the landing page, providers as a map
// of url-safe ids each with an https issuer, a client id and a client secret).
// No message quotes a value of a provider.
function checkSsoConfig (config, problems) {
  const { ssoConfigProblems } = require('../../components/sso/src/configCheck.ts');
  for (const p of ssoConfigProblems(config)) problems.push(p);
}

// Registration email gate. When `account.emailVerification.requireAtRegistration`
// is true every registration needs a mailed code, so an incomplete mail
// configuration would block all sign-ups platform-wide. Refuse the boot instead
// of discovering it from the first failed registration.
function checkEmailVerificationGate (config, problems) {
  if (config.get('account:emailVerification:requireAtRegistration') !== true) return;
  const { describeMailCapability } = require('../../components/business/src/emails/mailCapability.ts');
  const capability = describeMailCapability(config);
  if (capability.ok) return;
  problems.push({
    message: "'account.emailVerification.requireAtRegistration: true' requires a complete mail configuration (every registration needs a mailed code): " +
      capability.problems.join('; ') + '. Fix services.email or set the gate to false.',
    path: ['account', 'emailVerification', 'requireAtRegistration'],
    payload: { method: capability.method, problems: capability.problems }
  });
}

// services.email.mergeLanguage: a typo must not silently fall back to the
// Mandrill account default.
function checkMergeLanguage (config, problems) {
  const { describeMergeLanguage } = require('../../components/business/src/emails/mailCapability.ts');
  for (const message of describeMergeLanguage(config).problems) {
    problems.push({ message, path: ['services', 'email', 'mergeLanguage'], payload: { value: config.get('services:email:mergeLanguage') } });
  }
}

// services.email.templateLinkHosts: host names, or one leading `*.` label on a
// domain where others get no names (a short guard: a top-level domain, a
// common second-level one, a well-known hosting domain, an IP address). An
// entry that is neither would otherwise be dropped without a word.
function checkTemplateLinkHosts (config, problems) {
  const { templateLinkHostsProblems } = require('../../components/business/src/emails/sensitiveTemplates.ts');
  for (const message of templateLinkHostsProblems(config)) {
    problems.push({ message, path: ['services', 'email', 'templateLinkHosts'], payload: { value: config.get('services:email:templateLinkHosts') } });
  }
}

// The mail switches: `services.email.enabled` and each
// `services.email.send<Kind>` are booleans. The former object form of
// `enabled` (one sub-key per mail) is refused in EVERY scope, not only in the
// resolved value: a scope holding it under a higher `enabled: true` would be
// hidden by the resolution, and a mail switched off there would be sent.
function emailSwitchLayers (config) {
  const stores = config.store?.stores;
  if (stores == null) return [{ scope: 'config', info: '', email: config.get('services:email') }];
  return Object.entries(stores).map(([scope, store]) => ({
    scope,
    info: store.type === 'file' ? 'From file: ' + store.file : 'Type: ' + store.type,
    email: store.get('services:email')
  }));
}

function checkEmailSwitches (config, problems) {
  const { describeEmailSwitches } = require('../../components/business/src/emails/mailCapability.ts');
  for (const p of describeEmailSwitches(emailSwitchLayers(config))) {
    problems.push({ message: p.message, path: p.key.split('.'), payload: { scope: p.scope, info: p.info } });
  }
}

// MFA settings that cannot work refuse the boot here, where the message is
// clear; the login-path normalizer stays non-throwing so a typo never bricks
// logins.
function checkMfaConfig (config, problems) {
  const { describeMfaConfig } = require('../../components/business/src/mfa/configCheck.ts');
  for (const p of describeMfaConfig(config.get('services:mfa')).problems) {
    problems.push({ message: 'MFA: ' + p.message, path: p.path, payload: {} });
  }
}

// hostedSites shape (names, exactly one of static/proxy, upstream loop, header
// allow-list, topology), and a row of the boot cache that names a site of this
// core's files (a row only adds sites: the row is dropped, as its load would
// leave it out). The folder and username checks need the filesystem and the
// users database: the api-server runs them before it listens.
function checkHostedSites (config, problems) {
  const { describeHostedSites, hostedSitesInputFromConfig } = require('../../components/business/src/hostedSites.ts');
  const { rowNamedFilesSitesProblems } = require('../../components/business/src/platformConfig/siteRows.ts');
  for (const message of describeHostedSites(hostedSitesInputFromConfig(config)).problems) {
    problems.push({ message, path: ['hostedSites'], payload: {} });
  }
  for (const { name, message } of rowNamedFilesSitesProblems(config)) {
    problems.push({ message, path: ['hostedSites', name], payload: {} });
  }
}

// Setup and administration keys: portal.site must name a configured hosted
// site, the origins, setup.*, auth.adminAccessKeyScope, admin.session.*.
function checkAdminConfig (config, problems) {
  const { describeAdminConfig } = require('../../components/business/src/admin/config.ts');
  for (const p of describeAdminConfig(config).problems) {
    problems.push({ message: p.message, path: p.path, payload: {} });
  }
}

// adapterRoutes shape (names, upstream origin and loop, claimed paths, limits).
// The `adapter` account check needs the users database: the api-server and
// master run it before they serve.
function checkAdapterRoutes (config, problems) {
  const { describeAdapterRoutes, adapterRoutesInputFromConfig } = require('../../components/business/src/adapterRoutes.ts');
  for (const message of describeAdapterRoutes(adapterRoutesInputFromConfig(config)).problems) {
    problems.push({ message, path: ['adapterRoutes'], payload: {} });
  }
}

// oauth.clientMetadataDocuments: mode, host lists, bounds, the template (shape
// only; its scope is checked against the extension's grammar at boot).
function checkClientMetadataDocuments (config, problems) {
  const { describeClientMetadataConfig } = require('../../components/oauth2/src/clientMetadataConfig.ts');
  for (const message of describeClientMetadataConfig(config.get('oauth:clientMetadataDocuments')).problems) {
    problems.push({ message, path: ['oauth', 'clientMetadataDocuments'], payload: {} });
  }
}

// The developer space settings: oauth.developerTerms, oauth.clientRegistration.limits / audiences.
function checkDeveloperConfig (config, problems) {
  const { describeDeveloperConfig } = require('../../components/oauth2/src/developer/config.ts');
  for (const p of describeDeveloperConfig(config).problems) {
    problems.push({ message: p.message, path: p.path, payload: {} });
  }
}

// oauth.clientSecretCacheSeconds: an integer from 0 (off) to 3600. A typo must
// not silently keep successful client-secret checks longer than meant.
function checkClientSecretCache (config, problems) {
  const { clientSecretCacheProblem } = require('../../components/oauth2/src/clientSecretCache.ts');
  const value = config.get('oauth:clientSecretCacheSeconds');
  const message = clientSecretCacheProblem(value);
  if (message != null) problems.push({ message, path: ['oauth', 'clientSecretCacheSeconds'], payload: { value } });
}

// http.trustedProxies: every entry must compile (IP, CIDR or a proxy-addr name).
function checkTrustedProxies (config, problems) {
  const { checkTrustedProxiesConfig } = require('../../components/middleware/src/clientIp.ts');
  for (const p of checkTrustedProxiesConfig(config.get('http:trustedProxies'), config.get('cluster:hfsWorkers')).problems) {
    problems.push({ message: p.message, path: p.path, payload: {} });
  }
}

// webhooks.allowedPrivateHosts entries (host names, IPs, CIDR ranges) and
// webhooks.requestTimeoutMs.
function checkWebhooks (config, problems) {
  const { describeWebhooksConfig } = require('../../components/business/src/webhooks/destination.ts');
  for (const p of describeWebhooksConfig(config.get('webhooks')).problems) {
    problems.push({ message: p.message, path: p.path, payload: {} });
  }
}

// cmc.allowedPrivateHosts: the private peers counterparty calls may reach.
// cmc.trustedPeers: the pinned identity hosts of counterparties.
// cmc.allowedPeerHosts: the counterparty platforms exchanges are limited to.
function checkCmcOutbound (config, problems) {
  const { describeCmcConfig } = require('../../components/business/src/outbound/peerFetch.ts');
  for (const p of describeCmcConfig(config.get('cmc'), config.get('cluster:allowInsecurePeerUrl') === true).problems) {
    problems.push({ message: p.message, path: p.path, payload: {} });
  }
}

// integrity.algorithm: the checksums of events and accesses (attachments: always sha256).
// md5 and sha1 are refused, like any value outside the accepted list.
function checkIntegrityAlgorithm (config, problems) {
  const { integrityAlgorithmProblem } = require('../../components/business/src/integrity/algorithms.ts');
  const algorithm = config.get('integrity:algorithm');
  const problem = integrityAlgorithmProblem(algorithm);
  if (problem != null) problems.push({ message: problem + '.', path: ['integrity', 'algorithm'], payload: { algorithm } });
}

// account.autoDeletion: value shapes and bounds, and an inactivity preset
// with access tracking off (inactivity cannot be measured).
function describeAutoDeletion (config) {
  const { describeAutoDeletionConfig } = require('../../components/business/src/autoDeletion/config.ts');
  const { describeMailCapability } = require('../../components/business/src/emails/mailCapability.ts');
  return describeAutoDeletionConfig(config.get('account:autoDeletion'), {
    accessTrackingActive: config.get('accessTracking:isActive') !== false,
    mailOk: describeMailCapability(config).ok,
    accountAppSet: !isMissingOrSentinel(config.get('service:account'))
  });
}

function checkAutoDeletion (config, problems) {
  for (const p of describeAutoDeletion(config).problems) {
    problems.push({ message: 'account.autoDeletion: ' + p.path.slice(2).join('.') + ' ' + p.message, path: p.path, payload: {} });
  }
}

// accountErasure.ledger: value shapes (enabled, retentionDays, hmacKey).
function checkErasureLedger (config, problems) {
  const { describeErasureLedgerConfig } = require('../../components/business/src/erasureLedger/config.ts');
  for (const p of describeErasureLedgerConfig(config.get('accountErasure:ledger')).problems) {
    problems.push({ message: p.path.join('.') + ' ' + p.message, path: p.path, payload: {} });
  }
}

// managedStorage.onUserDelete (keep | erase) and managedStorage.retentionDays
// (whole days >= 1, or null): a typo must not erase, nor keep forever.
function checkManagedStorageRetention (config, problems) {
  const { describeManagedRetentionConfig } = require('../../components/business/src/managedStorage/retention.ts');
  for (const p of describeManagedRetentionConfig(config).problems) {
    problems.push({ message: p.path.join('.') + ' ' + p.message, path: p.path, payload: {} });
  }
}

// account.storageUsed.intervalHours: hours between two storage-size passes,
// 0 turns the job off. A typo must not silently turn it off.
function checkStorageUsed (config, problems) {
  const value = config.get('account:storageUsed:intervalHours');
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    problems.push({ message: 'account.storageUsed.intervalHours must be a number of hours >= 0 (0 turns the storage-size job off).', path: ['account', 'storageUsed', 'intervalHours'], payload: { value } });
  }
}

// auth.passwordCheckConcurrency / passwordCheckQueue: integers >= 0. A typo
// must not silently drop the limit, nor make every password check refused.
function checkPasswordCheckLimit (config, problems) {
  const { describePasswordCheckLimit } = require('../../components/business/src/auth/passwordCheckLimit.ts');
  for (const p of describePasswordCheckLimit(config.get('auth')).problems) {
    problems.push({ message: p.path.join('.') + ' ' + p.message + '.', path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

// limits.*: integers >= 0. A typo must not silently turn a limit off, nor
// back to its default.
function checkAccountLimits (config, problems) {
  const { describeLimits } = require('../../components/business/src/limits/accountLimits.ts');
  for (const p of describeLimits((key) => config.get(key)).problems) {
    problems.push({ message: p.path.join('.') + ' ' + p.message + '.', path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

// storages.engines.postgresql.statementTimeoutMs / idleInTransactionTimeoutMs:
// integers >= 0. A typo must not silently drop the limit.
function checkPgTimeLimits (config, problems) {
  const { describePgTimeLimits } = require('../../storages/engines/postgresql/src/timeLimits.ts');
  for (const p of describePgTimeLimits(config.get('storages:engines:postgresql')).problems) {
    problems.push({ message: p.path.join('.') + ' ' + p.message + '.', path: p.path, payload: { value: config.get(p.path.join(':')) } });
  }
}

// core.id becomes a DNS label and the host of derived core URLs; on a
// multi-core deployment core.url is where peers send the admin key.
function checkCoreIdentity (config, problems) {
  const { coreIdProblem, peerUrlProblem, insecurePeerUrlAllowed } = require('../../components/platform/src/coreIdentity.ts');
  const coreId = config.get('core:id');
  if (coreId != null) {
    const problem = coreIdProblem(coreId);
    if (problem != null) problems.push({ message: problem + '.', path: ['core', 'id'], payload: { coreId } });
  }
  if (config.get('core:isSingleCore') !== false) return;
  const coreUrl = config.get('core:url');
  if (coreUrl == null || coreUrl === '') return;
  const problem = peerUrlProblem(coreUrl, { allowInsecure: insecurePeerUrlAllowed(config) });
  if (problem != null) problems.push({ message: problem + '.', path: ['core', 'url'], payload: { coreUrl } });
}

// The core-to-core credential: cluster.peerAuth is a known mode, a signing
// mode has its cluster.peerKey, and that key is not the admin key (its
// strength is checked with the optional secrets).
function checkPeerAuth (config, problems) {
  const { peerAuthConfigProblems } = require('../../components/business/src/auth/peerSignature.ts');
  for (const p of peerAuthConfigProblems((k) => config.get(k))) {
    // No configured value in the payload: a misplaced key would be logged.
    problems.push({ message: p.message + '.', path: p.path, payload: { path: p.path.join(':') } });
  }
}

// A multi-core node that still authenticates its core-to-core calls with the
// admin key: said once at boot, until the platform switches to signed calls.
function peerAuthWarnings (config) {
  const warning = require('../../components/business/src/auth/peerSignature.ts').peerAuthAdminKeyWarning(config);
  return warning == null ? [] : [warning];
}

// The rqlite platform database without credentials on its HTTP API: said once
// at boot (also by bin/check-config.js and the `cluster-credentials` setup
// check). A password of the wrong shape refuses the boot (checkRqliteAuth).
function rqliteAuthWarnings (config) {
  const { readAuthConfig, missingCredentialsWarning } = require('../../storages/engines/rqlite/src/auth.ts');
  let auth;
  try {
    auth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  } catch {
    return [];
  }
  const warning = missingCredentialsWarning(config.get('storages:platform:engine'), auth);
  return warning == null ? [] : [warning];
}

// cluster.ca.nodeCertDays: a whole number of days from 1 to 3650. A typo must
// not surface only when the CA holder signs a joining core's certificate.
function checkNodeCertDays (config, problems) {
  const { nodeCertDaysProblem } = require('../../components/business/src/bootstrap/ClusterCA.ts');
  const value = config.get('cluster:ca:nodeCertDays');
  const message = nodeCertDaysProblem(value);
  if (message != null) problems.push({ message: message + '.', path: ['cluster', 'ca', 'nodeCertDays'], payload: { value } });
}

// A multi-core node (core.ip set) that spawns its own rqlited needs Raft TLS:
// its Raft port listens on all interfaces. Same rule as rqliteProcess.start(),
// checked here too so the boot fails at config time, naming the config path.
function checkRaftTls (config, problems) {
  const { raftTlsProblem } = require('../../storages/engines/rqlite/src/rqliteProcess.ts');
  const problem = raftTlsProblem({
    coreIp: config.get('core:ip'),
    tls: config.get('storages:engines:rqlite:tls'),
    external: config.get('storages:engines:rqlite:external'),
    platformEngine: config.get('storages:platform:engine')
  });
  if (problem == null) return;
  problems.push({
    message: problem,
    path: ['storages', 'engines', 'rqlite', 'tls'],
    payload: { 'core.ip': config.get('core:ip') }
  });
}

// storages.engines.rqlite.auth: the shape of the credentials on the rqlite HTTP
// API, read the way the engine and the master read it (the password's
// strength is checked with the optional secrets). Not read with the PostgreSQL
// platform engine.
function checkRqliteAuth (config, problems) {
  if ((config.get('storages:platform:engine') || 'rqlite') !== 'rqlite') return;
  const auth = config.get('storages:engines:rqlite:auth');
  // A password that is not a string is reported by checkOptionalSecrets.
  if (auth != null && typeof auth === 'object' && auth.password != null && typeof auth.password !== 'string') return;
  const { readAuthConfig } = require('../../storages/engines/rqlite/src/auth.ts');
  try {
    readAuthConfig(auth);
  } catch (err) {
    problems.push({
      message: err.message + '.',
      path: ['storages', 'engines', 'rqlite', 'auth']
    });
  }
}

// Inside the published image (PRYV_IMAGE_TAG is baked into it), refuse to boot
// when the user data root (per-user databases, attachments, SQLite audit and
// series) would sit on the container's own filesystem or on a tmpfs: it would
// be lost when the container is recreated. Only the mount the path lands on is
// checked; a named volume, a bind mount or an anonymous volume all count as
// mounted. Raw installs never see PRYV_IMAGE_TAG, where "mount point /" is a
// real disk, so the check must stay behind it.
// The managed store's SQLite root (`storages.managed.sqlite.path`, default
// var-pryv/managed-users, outside the users directory by design) is checked
// the same way when the store is mounted on the SQLite engine.
const MANAGED_SQLITE_DEFAULT_ROOT = path.resolve(__dirname, '../../var-pryv/managed-users');

function checkUserDataRootPersistence (config, problems, deps = {}) {
  const env = deps.env || process.env;
  if (typeof env.PRYV_IMAGE_TAG !== 'string' || env.PRYV_IMAGE_TAG === '') return;
  if (env.PRYV_EPHEMERAL_DATA_OK === 'true') return;
  const engines = {
    base: config.get('storages:base:engine'),
    file: config.get('storages:file:engine'),
    audit: config.get('storages:audit:engine'),
    series: config.get('storages:series:engine')
  };
  const roots = [];
  const usesRoot = engines.base === 'sqlite' || engines.file === 'filesystem' ||
    engines.audit === 'sqlite' || engines.series === 'sqlite';
  const rootSetting = config.get('storages:engines:sqlite:path');
  if (usesRoot && typeof rootSetting === 'string' && rootSetting !== '') {
    roots.push({
      dataRoot: path.resolve(rootSetting),
      path: ['storages', 'engines', 'sqlite', 'path'],
      what: "user data root 'storages.engines.sqlite.path'",
      lost: 'per-user databases, attachments and the SQLite audit log written there are lost when the container is recreated',
      example: "'storages.engines.sqlite.path: /app/data/users'"
    });
  }
  if (config.get('managedStorage:active') === true) {
    const managedEngine = config.get('storages:managed:engine') || engines.base;
    if (managedEngine === 'sqlite') {
      const managedSetting = config.get('storages:managed:sqlite:path');
      roots.push({
        dataRoot: typeof managedSetting === 'string' && managedSetting !== '' ? path.resolve(managedSetting) : MANAGED_SQLITE_DEFAULT_ROOT,
        path: ['storages', 'managed', 'sqlite', 'path'],
        what: "managed store root 'storages.managed.sqlite.path'",
        lost: 'the managed data of every account (and the data retained for erased accounts) written there is lost when the container is recreated',
        example: "'storages.managed.sqlite.path: /app/data/managed-users'"
      });
    }
  }
  if (roots.length === 0) return;
  let mountinfo;
  try {
    mountinfo = (deps.readMountinfo || (() => fs.readFileSync('/proc/self/mountinfo', 'utf8')))();
  } catch (err) {
    logger?.debug('user data root check skipped, mount table unreadable: ' + (err instanceof Error ? err.message : String(err)));
    return;
  }
  for (const root of roots) {
    const best = mountOf(root.dataRoot, mountinfo);
    if (best == null || (best.mountPoint !== '/' && best.fstype !== 'tmpfs')) continue;
    problems.push({
      message: `${root.what} (${root.dataRoot}) is on the container's ephemeral filesystem (${best.mountPoint}, ${best.fstype}): ${root.lost}. Point it at a mounted volume, e.g. ${root.example} with '-v /host/pryv/data:/app/data', or set PRYV_EPHEMERAL_DATA_OK=true for a throwaway container.`,
      path: root.path,
      payload: { path: root.dataRoot, mountPoint: best.mountPoint, fstype: best.fstype, engines }
    });
  }
}

// The mount `dataRoot` lands on, from a /proc/self/mountinfo text; null when none covers it.
function mountOf (dataRoot, mountinfo) {
  let best = null;
  for (const line of mountinfo.split('\n')) {
    if (line === '') continue;
    const fields = line.split(' ');
    const separator = fields.indexOf('-', 6);
    if (fields.length < 5 || separator === -1) continue;
    const mountPoint = fields[4].replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    const covers = mountPoint === '/' || dataRoot === mountPoint || dataRoot.startsWith(mountPoint + '/');
    // On equal length the later line wins: a later mount shadows an earlier one at the same point.
    if (covers && (best == null || mountPoint.length >= best.mountPoint.length)) {
      best = { mountPoint, fstype: fields[separator + 1] };
    }
  }
  return best;
}

// service.api / register / access: set (the files, or the service
// information of serviceInfoUrl), or derived by the public-url plugin from
// this core's public URL. These three keys are not platform-store keys. A core
// with neither would boot and answer every registration with an error after
// creating the account. The master runs no public-url plugin: a public URL is
// enough here, the workers derive from it. "A public URL" is what the plugin
// derives from: core.url as the core-identity plugin leaves it (explicit, or
// https://<core.id>.<dns.domain> when dnsLess is off), or dnsLess.publicUrl
// with dnsLess active. dns.domain with dnsLess active and no URL gives none.
const DERIVED_SERVICE_FIELDS = ['api', 'register', 'access'];
function checkDerivedServiceUrls (config, problems) {
  if (config.get('core:url')) return;
  if (config.get('dnsLess:isActive') === true && config.get('dnsLess:publicUrl')) return;
  const missing = DERIVED_SERVICE_FIELDS.filter((f) => {
    const v = (config.get('service') || {})[f];
    return typeof v !== 'string' || v === '';
  });
  if (missing.length === 0) return;
  problems.push({
    message: 'service.api, service.register and service.access are not set and cannot be derived: this core has no ' +
      'public URL. Set dnsLess.publicUrl (single core), core.url (a DNSless multi-core member) or dns.domain + core.id ' +
      'with dnsLess.isActive: false (multi-core with per-user subdomains), or set them under `service:`.',
    path: ['service'],
    payload: { missing }
  });
}

/**
 * @param {object} [opts]
 * @param {Function} [opts.defer] - for a required value the platform store may
 *   hold (business/src/platformConfig/deferred.ts `deferrer`): a value missing
 *   here is checked again once the store is loaded instead of refusing the boot
 * @param {Function} [opts.watch] - for a required value that is present
 *   (deferred.ts `cacheWatcher`): one the boot cache gave is checked again
 *   once the store is loaded (its row may be gone)
 */
async function validate (config, opts = {}) {
  // Collect every validation problem in one pass so the operator sees the
  // full list in a single boot-and-fail cycle instead of one-per-restart.
  const problems = [];
  const defer = opts.defer ?? null;
  const watch = opts.watch ?? null;

  checkIncompleteFields(config.get(), false, [], null, problems, config);

  const service = config.get('service') || {};
  const missing = REQUIRED_SERVICE_FIELDS.filter((f) => {
    const message = `required service field 'service.${f}' missing: /service/info would be invalid. Set it in your override-config.yml under \`service:\` or in the platform store.`;
    const recheck = (c) => serviceFieldMissing((c.get('service') || {})[f]) ? message : null;
    if (!serviceFieldMissing(service[f])) {
      if (watch != null) watch('service.' + f, message, recheck);
      return false;
    }
    if (defer == null || (service[f] != null && service[f] !== '')) return true;
    return !defer('service.' + f, message, recheck);
  });
  if (missing.length > 0) {
    problems.push({
      message: 'required service fields missing — /service/info would be invalid. Set them in your override-config.yml under `service:`.',
      path: ['service'],
      payload: { missing, required: REQUIRED_SERVICE_FIELDS }
    });
  }

  checkRequiredWhen(config, problems, defer, watch);
  checkOptionalSecrets(config, problems);
  checkKeyRoot(config, problems);
  checkDerivedServiceUrls(config, problems);
  checkTrustedApps(config, problems, defer, watch);
  checkReturnOrigins(config, problems);
  checkAuditOnUserDeleteMode(config, problems);
  checkAuditChain(config, problems);
  checkPlatformTrailFilter(config, problems);
  checkPlatformTrailRetention(config, problems);
  checkAccountTrailsRetention(config, problems);
  checkEventDeletionRecordsRetention(config, problems);
  checkDnsTopologyConsistency(config, problems);
  checkDnsLessExplicit(config, problems);
  checkPlatformEngineTopology(config, problems);
  checkSeriesEngineDependency(config, problems);
  checkSsoConfig(config, problems);
  checkEmailVerificationGate(config, problems);
  checkMergeLanguage(config, problems);
  checkTemplateLinkHosts(config, problems);
  checkEmailSwitches(config, problems);
  checkMfaConfig(config, problems);
  checkHostedSites(config, problems);
  checkAdminConfig(config, problems);
  checkAdapterRoutes(config, problems);
  checkTrustedProxies(config, problems);
  checkWebhooks(config, problems);
  checkCmcOutbound(config, problems);
  checkIntegrityAlgorithm(config, problems);
  checkAutoDeletion(config, problems);
  checkErasureLedger(config, problems);
  checkManagedStorageRetention(config, problems);
  checkStorageUsed(config, problems);
  checkPasswordCheckLimit(config, problems);
  checkPgTimeLimits(config, problems);
  checkAccountLimits(config, problems);
  checkUserDataRootPersistence(config, problems);
  checkCoreIdentity(config, problems);
  checkPeerAuth(config, problems);
  checkNodeCertDays(config, problems);
  checkRaftTls(config, problems);
  checkRqliteAuth(config, problems);
  checkAudienceBoundSessions(config, problems);
  checkPerUserIssuer(config, problems);
  checkClientMetadataDocuments(config, problems);
  checkDeveloperConfig(config, problems);
  checkClientSecretCache(config, problems);

  return problems;
}

/**
 * `oauth.perUserIssuer`: a boolean (or the strings `true` / `false`), on the
 * DNS topology with `dns.domain` only: an operator who turns it on where no
 * account host exists expects an effect, so the boot refuses it.
 */
function checkPerUserIssuer (config, problems) {
  const { perUserIssuerProblems } = require('../../components/oauth2/src/perUserIssuer.ts');
  for (const message of perUserIssuerProblems(config)) problems.push({ message, path: ['oauth', 'perUserIssuer'] });
}

/**
 * `oauth.audienceBoundSessions` is a security switch: a boolean, or the
 * strings `true` / `false` (an environment variable); anything else stops the
 * boot rather than being read as off.
 */
function checkAudienceBoundSessions (config, problems) {
  const { audienceBoundSessionsProblem } = require('../../components/oauth2/src/audienceBinding.ts');
  const message = audienceBoundSessionsProblem(config.get('oauth:audienceBoundSessions'));
  if (message != null) problems.push({ message, path: ['oauth', 'audienceBoundSessions'] });
}

/**
 * Parse all string fields and record a problem for each "REPLACE" sentinel
 * or unresolved `${VAR}` env placeholder. Stops recursing on `active:false`
 * or `enabled:false` blocks.
 *
 * Each problem's payload names the layer (scope) that sets the placeholder
 * itself, and carries that one value, never its block (which can hold real
 * secrets next to it, and can come from another layer).
 *
 * @param {*} obj The object to inspect
 * @param {Array<string>|false} finalPath is !== false the path of the first array on the way: a layer sets an
 *   array as a whole, so the array's own layer is the layer of each of its items
 * @param {Array<string>} parentPath path to display in case of error. If in array the index of the array is happened to the path
 * @param {string|null} key the key to construct the path
 * @param {Array<object>} problems accumulator for all problems found
 * @param {object} config the boiler config store (for `getScopeAndValue`)
 */
function checkIncompleteFields (obj, finalPath, parentPath, key, problems, config) {
  const path = key != null ? parentPath.concat(key) : parentPath;
  if (typeof obj === 'undefined' || obj === null) return;
  if (typeof obj === 'string') {
    if (obj.includes('REPLACE')) {
      problems.push({ message: 'field content should be replaced', path, payload: placeholderPayload(obj, finalPath || path, config) });
    }
    // Unresolved env-var placeholder (`${FOO}`): nothing in the stack expands
    // these, so the literal string reaches consumers and (for paths) creates
    // a literal `${FOO}` directory on disk. Report it.
    const envMatch = obj.match(/\$\{([A-Z_][A-Z0-9_]*)\}/);
    if (envMatch) {
      problems.push({
        message: `unresolved env placeholder \${${envMatch[1]}} — export ${envMatch[1]} or replace the literal in config`,
        path,
        payload: { ...placeholderPayload(obj, finalPath || path, config), envVar: envMatch[1] }
      });
    }
  }
  if (typeof obj === 'object') {
    // Skip REPLACE scan on disabled blocks — operators leave `REPLACE ME`
    // sentinels on fields they don't use (e.g. letsEncrypt.atRestKey
    // when letsEncrypt.enabled=false), and these would otherwise fail-fast
    // the whole startup.
    if (obj.active === false) return;
    if (obj.enabled === false) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        checkIncompleteFields(obj[i], finalPath || path, path, i, problems, config);
      }
    } else {
      for (const k of Object.keys(obj)) {
        checkIncompleteFields(obj[k], finalPath, path, k, problems, config);
      }
    }
  }
}

/**
 * Payload of a placeholder problem: the placeholder value and the layer that
 * sets it, looked up at `scopePath` (the value's own path, or the array that
 * holds it); no scope when no layer is found.
 */
function placeholderPayload (value, scopePath, config) {
  const found = config.getScopeAndValue(scopePath.join(':'));
  return { value, scope: found?.scope ?? null, info: found?.info ?? '' };
}

function formatProblem (p) {
  return 'Configuration is invalid at [' + (p.path || []).join(':') + '] ' + p.message;
}

/**
 * Report all validation problems to BOTH the boiler logger and stderr.
 *
 * The logger's only sink is the configured log file, which on a fresh deploy
 * may not exist yet / be unwritable - the logger then silently swallows the
 * writes and the operator sees a bare `exit 1` with no diagnostics. Mirroring
 * to stderr unconditionally guarantees the problems reach the operator
 * (terminal, systemd journal, container stdout) even when the file sink is
 * dead. Does NOT exit - the caller decides that.
 */
function reportProblems (problems) {
  if (logger == null) logger = getLogger('validate-config');
  const header = `Configuration is invalid — ${problems.length} problem(s) found:`;
  logger.error(header);
  process.stderr.write('[config-validation] ' + header + '\n');
  for (const p of problems) {
    logger.error(formatProblem(p), p.payload);
    process.stderr.write('[config-validation] ' + formatProblem(p) + '\n');
  }
}

/**
 * Non-fatal configuration findings. Logged at every boot; never stop the boot.
 *
 * These are settings that leave a shipped-on feature unable to work. The
 * operator did not ask for the feature, so refusing the boot would punish an
 * upgrade; saying nothing would leave the feature silently dead.
 */
function collectWarnings (config) {
  const warnings = [];
  const {
    describeVerificationMail,
    describeMailCapability,
    isInProcessSmtpMissing,
    enabledMailKinds,
    MAIL_KINDS
  } = require('../../components/business/src/emails/mailCapability.ts');
  const status = describeVerificationMail(config);
  // In-process delivery with no SMTP host: mail is not configured. Sends are
  // skipped quietly at runtime; this is the one place that says so.
  const kinds = isInProcessSmtpMissing(config.get('services:email')) ? enabledMailKinds(config) : [];
  if (kinds.length > 0) {
    const names = kinds.map((k) => MAIL_KINDS[k]);
    const list = names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    // A non-empty host read as a placeholder is shown (a host is no secret),
    // so a real host taken for one can be spotted from the log alone.
    const host = config.get('services:email:smtp:host');
    const shown = typeof host === 'string' && host.trim() !== '' ? ": it is '" + host + "'" : '';
    warnings.push("'services.email' is incomplete (" + describeMailCapability(config).problems.join('; ') + shown + '): ' +
      'mail is not configured, so the ' + list + ' mails are not sent (the requests that send them still succeed' +
      (kinds.includes('verifyEmail') ? '; account email addresses cannot be proved' : '') + '). ' +
      "Set 'services.email.smtp' (host, port, auth) to send them, or set 'services.email.enabled: false' to turn mail off explicitly.");
  }
  // (A verification mail stopped by the missing SMTP host is in the warning above.)
  if (!status.enabled && status.reason !== 'disabled' &&
      !(status.explicit && status.reason === 'missing-page-url') &&
      !(kinds.length > 0 && status.reason === 'mail-not-configured')) {
    const why = status.reason === 'missing-page-url'
      ? "'auth.emailVerificationPageURL' is not set"
      : "'services.email' is incomplete (" + describeMailCapability(config).problems.join('; ') + ')';
    warnings.push('email verification is on by default but ' + why +
      ': verification mails are not sent and account email addresses cannot be proved. ' +
      'Set the missing keys (the page is the /verify-email route of your auth UI), or set ' +
      "'services.email.sendVerifyEmail: false' to turn the feature off explicitly.");
  }
  const { describeMergeLanguage } = require('../../components/business/src/emails/mailCapability.ts');
  warnings.push(...describeMergeLanguage(config).warnings);
  const { describeMfaConfig } = require('../../components/business/src/mfa/configCheck.ts');
  warnings.push(...describeMfaConfig(config.get('services:mfa')).warnings);
  const { describeHostedSites, hostedSitesInputFromConfig } = require('../../components/business/src/hostedSites.ts');
  warnings.push(...describeHostedSites(hostedSitesInputFromConfig(config)).warnings);
  const { describeAdapterRoutes, adapterRoutesInputFromConfig } = require('../../components/business/src/adapterRoutes.ts');
  warnings.push(...describeAdapterRoutes(adapterRoutesInputFromConfig(config)).warnings);
  const { checkTrustedProxiesConfig } = require('../../components/middleware/src/clientIp.ts');
  warnings.push(...checkTrustedProxiesConfig(config.get('http:trustedProxies'), config.get('cluster:hfsWorkers')).warnings);
  warnings.push(...revocationLagWarnings(config));
  warnings.push(...describeAutoDeletion(config).warnings);
  const { describeErasureLedgerConfig } = require('../../components/business/src/erasureLedger/config.ts');
  warnings.push(...describeErasureLedgerConfig(config.get('accountErasure:ledger')).warnings);
  const { describePgTimeLimits } = require('../../storages/engines/postgresql/src/timeLimits.ts');
  warnings.push(...describePgTimeLimits(config.get('storages:engines:postgresql')).warnings);
  const { describeLimits } = require('../../components/business/src/limits/accountLimits.ts');
  warnings.push(...describeLimits((key) => config.get(key)).warnings);
  warnings.push(...auditEngineWarnings(config));
  warnings.push(...auditFilterWarnings(config));
  const { describePlatformTrailRetention } = require('../../components/audit/src/platformTrailRetention.ts');
  warnings.push(...describePlatformTrailRetention(config).warnings);
  const { describeAccountTrailsRetention } = require('../../components/audit/src/accountTrailsRetention.ts');
  warnings.push(...describeAccountTrailsRetention(config).warnings);
  warnings.push(...oauthWarnings(config));
  const { describeClientMetadataConfig } = require('../../components/oauth2/src/clientMetadataConfig.ts');
  warnings.push(...describeClientMetadataConfig(config.get('oauth:clientMetadataDocuments')).warnings);
  const { describeDeveloperConfig } = require('../../components/oauth2/src/developer/config.ts');
  warnings.push(...describeDeveloperConfig(config).warnings);
  warnings.push(...ssoWarnings(config));
  warnings.push(...peerAuthWarnings(config));
  warnings.push(...rqliteAuthWarnings(config));
  warnings.push(...require('../../components/business/src/keys/keyRoot.ts').describeKeyRoot(config).warnings);
  const { describePasswordCheckLimit } = require('../../components/business/src/auth/passwordCheckLimit.ts');
  warnings.push(...describePasswordCheckLimit(config.get('auth')).warnings);
  warnings.push(...requesterDisplayWarnings(config));
  const childClip = require('../../components/business/src/accesses/childClipConfig.ts').childClipProblem(config.get('accesses:childClip'));
  if (childClip != null) warnings.push(childClip);
  // cmc.allowedPeerHosts: an empty list, or a pinned host it leaves out.
  warnings.push(...require('../../components/business/src/outbound/peerFetch.ts').describeCmcConfig(config.get('cmc')).warnings);
  warnings.push(...bootCachePersistenceWarnings(config));
  return warnings;
}

/**
 * Inside the published image, the boot cache of the platform configuration
 * (business/src/platformConfig/cachePath.ts) on the container's own
 * filesystem or a tmpfs: lost at each recreation of the container, so the
 * keys read before the platform store answers fall back to the files at
 * every deploy, and a start while the store does not answer runs on the
 * files. A warning, not a problem: nothing is lost that the next load does
 * not write again.
 */
function bootCachePersistenceWarnings (config, deps = {}) {
  const env = deps.env || process.env;
  if (typeof env.PRYV_IMAGE_TAG !== 'string' || env.PRYV_IMAGE_TAG === '' || env.PRYV_EPHEMERAL_DATA_OK === 'true') return [];
  const { cacheFilePath } = require('../../components/business/src/platformConfig/cachePath.ts');
  const file = cacheFilePath(config);
  if (file == null) return [];
  let mountinfo;
  try {
    mountinfo = (deps.readMountinfo || (() => fs.readFileSync('/proc/self/mountinfo', 'utf8')))();
  } catch {
    return [];
  }
  const best = mountOf(path.dirname(file), mountinfo);
  if (best == null || (best.mountPoint !== '/' && best.fstype !== 'tmpfs')) return [];
  return [`the boot cache of the platform configuration (${file}) is on the container's ephemeral filesystem (${best.mountPoint}, ${best.fstype}): ` +
    'it is lost when the container is recreated (the keys read before the platform store answers then take the files\' values until the next restart, ' +
    "and a start while the store does not answer runs on the files). Set 'platform.configStore.cacheFile' to a path on a mounted volume, " +
    "e.g. '/app/data/platform-config-cache.json'."];
}

/**
 * `access.requesterDisplay` is 'declared' or 'off'; any other value counts as
 * 'off' (fail closed), which an operator who set it would not guess.
 */
function requesterDisplayWarnings (config) {
  const warnings = [];
  const mode = config.get('access:requesterDisplay');
  // Unset reads as the documented default, 'declared' (as in the route).
  if (mode !== undefined && mode !== 'declared' && mode !== 'off') {
    warnings.push("'access.requesterDisplay' must be 'declared' or 'off': as it is, it counts as 'off' " +
      '(the auth page shows no name, logo or purpose declared by an app).');
  }
  // A declared logo is served only when its URL host equals an entry: an
  // entry the URL parser would write otherwise never matches, silently.
  const logoHosts = config.get('access:logoHosts');
  if (logoHosts !== undefined && !Array.isArray(logoHosts)) {
    warnings.push("'access.logoHosts' must be a list of host names (e.g. logos.example.com): as it is, no declared logo is served.");
  } else if (Array.isArray(logoHosts)) {
    const malformed = logoHosts.filter((h) => !isUrlHost(h));
    if (malformed.length > 0) {
      warnings.push(`'access.logoHosts' entries ${malformed.map((h) => JSON.stringify(h)).join(', ')} never match a logo URL: ` +
        'write the host alone, without scheme, path, trailing dot or the default port 443 ' +
        '(another port as host:port; an international name in its xn-- form).');
    }
  }
  return warnings;
}

/** Whether `entry` is written exactly as a URL parser writes an https URL's host. */
function isUrlHost (entry) {
  if (typeof entry !== 'string' || entry === '' || entry.endsWith('.')) return false;
  try {
    return new URL('https://' + entry).host === entry.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Audit records in PostgreSQL with the base storage in SQLite: the users index
 * is not in the audit database, so the database cannot refuse a record of an
 * erased account: the server does, from the moment the erasure has marked the
 * account (with `audit.onUserDelete: keep` such records are kept anyway).
 */
function auditEngineWarnings (config) {
  if (config.get('storages:audit:engine') !== 'postgresql' || config.get('storages:base:engine') === 'postgresql') return [];
  if (config.get('audit:active') === false || config.get('audit:onUserDelete') === 'keep') return [];
  return ["'storages.audit.engine: postgresql' with 'storages.base.engine: " + config.get('storages:base:engine') + "': " +
    'an audit record written in the last moment of an account erasure, by a call still running, is not refused and can stay. ' +
    "Set 'storages.audit.engine: sqlite' to have it refused."];
}

/** Audit filter entries that match no method: their records are not selected, nothing else says so. */
function auditFilterWarnings (config) {
  if (config.get('audit:active') === false) return [];
  const { unknownFilterMethods } = require('../../components/audit/src/validation.ts');
  return ['storage', 'syslog', 'platformTrail'].flatMap((target) => {
    const unknown = unknownFilterMethods(config.get('audit:' + target + ':filter'));
    if (unknown.length === 0) return [];
    return ["'audit." + target + ".filter' names methods that do not exist: " + unknown.map((m) => JSON.stringify(m)).join(', ') +
      '. They select nothing. Use a method id (as in the API reference), a group such as "events.all" or "admin-acts", or "all".'];
  });
}

/** Below this, an `oauth.stateKey` or `sso.stateKey` gets a boot warning. */
const STATE_KEY_MIN_LENGTH = 32;
/** Upper bound on `oauth.idTokenTTL`, seconds (same value as the oauth2 component's MAX_ID_TOKEN_TTL). */
const OAUTH_MAX_ID_TOKEN_TTL = 3600;

/**
 * OAuth settings that work but should be changed: a weak or shared state key
 * (an unset one is a boot problem when a consent page is set, see
 * REQUIRED_WHEN), a removed key still set, an unusable id_token lifetime, a
 * refresh retire grace shorter than the refresh reuse grace.
 */
function oauthWarnings (config) {
  const warnings = [];
  const stateKey = config.get('oauth:stateKey');
  const stateKeySet = typeof stateKey === 'string' && stateKey.length > 0;
  if (stateKeySet && stateKey === config.get('auth:adminAccessKey')) {
    warnings.push("'oauth.stateKey' equals 'auth.adminAccessKey': give it its own random value.");
  } else if (stateKeySet && stateKey.length < STATE_KEY_MIN_LENGTH) {
    warnings.push(`'oauth.stateKey' is shorter than ${STATE_KEY_MIN_LENGTH} characters: use a longer random value.`);
  }
  if (config.get('oauth:audAllowList') != null) {
    warnings.push("'oauth.audAllowList' is no longer read and can be removed: the accepted 'aud' values are registered per client " +
      '(bin/oauth-client.js create-registry --audience).');
  }
  const logoHosts = config.get('oauth:logoHosts');
  if (logoHosts != null && (!Array.isArray(logoHosts) || logoHosts.some((h) => typeof h !== 'string' || h.length === 0))) {
    warnings.push("'oauth.logoHosts' must be a list of host names (e.g. logos.example.com): as it is, no client logo is served.");
  } else if (Array.isArray(logoHosts)) {
    const malformed = logoHosts.filter((h) => /[/:@\s]|[^\x21-\x7e]/.test(h.replace(/:[0-9]+$/, '')) || /:443$/.test(h) || h.endsWith('.'));
    if (malformed.length > 0) {
      warnings.push(`'oauth.logoHosts' entries ${malformed.map((h) => JSON.stringify(h)).join(', ')} never match a logo URL: ` +
        'write the host alone, without scheme, path, trailing dot or the default port 443 ' +
        '(another port as host:port; an international name in its xn-- form).');
    }
  }
  if (config.get('oauth:requireAppAccountMfa') != null) {
    warnings.push("'oauth.requireAppAccountMfa' is no longer read and can be removed: it was never enforced " +
      '(app accounts are not required to enrol MFA).');
  }
  const idTokenTTL = config.get('oauth:idTokenTTL');
  if (idTokenTTL != null && !(Number.isInteger(Number(idTokenTTL)) && Number(idTokenTTL) > 0)) {
    warnings.push(`'oauth.idTokenTTL' is ${JSON.stringify(idTokenTTL)}: a positive number of seconds is expected; 300 is used.`);
  } else if (Number(idTokenTTL) > OAUTH_MAX_ID_TOKEN_TTL) {
    warnings.push(`'oauth.idTokenTTL' is ${idTokenTTL} s, above the ${OAUTH_MAX_ID_TOKEN_TTL} s maximum: id_tokens live ${OAUTH_MAX_ID_TOKEN_TTL} s.`);
  }
  // A client retrying a refresh within the reuse grace (a double-submit) gets
  // no new token; the token it holds must still work meanwhile.
  const retireGrace = Number(config.get('oauth:refreshRetireGraceSeconds') ?? 60);
  const reuseGrace = Number(config.get('oauth:refreshReuseGraceSeconds') ?? 10);
  if (Number.isFinite(retireGrace) && Number.isFinite(reuseGrace) && retireGrace < reuseGrace) {
    warnings.push(`'oauth.refreshRetireGraceSeconds' (${retireGrace}) is below 'oauth.refreshReuseGraceSeconds' (${reuseGrace}): ` +
      'a client retrying a refresh inside the reuse grace can be left with an expired access token. Keep it at or above.');
  }
  return warnings;
}

/**
 * Third-party sign-in settings that work but should be changed: a weak or
 * shared state-cookie key (an unset one is a boot problem, see
 * REQUIRED_WHEN). Silent while sign-in is disabled.
 */
function ssoWarnings (config) {
  const warnings = [];
  if (config.get('sso:enabled') !== true) return warnings;
  const stateKey = config.get('sso:stateKey');
  if (typeof stateKey !== 'string' || stateKey.length === 0) return warnings;
  if (stateKey === config.get('auth:adminAccessKey')) {
    warnings.push("'sso.stateKey' equals 'auth.adminAccessKey': give it its own random value.");
  } else if (stateKey === config.get('oauth:stateKey')) {
    warnings.push("'sso.stateKey' equals 'oauth.stateKey': give each its own random value.");
  } else if (stateKey.length < STATE_KEY_MIN_LENGTH) {
    warnings.push(`'sso.stateKey' is shorter than ${STATE_KEY_MIN_LENGTH} characters: use a longer random value.`);
  }
  return warnings;
}

/** Above this, a revocation-lag setting is clamped to it, with a boot warning. */
const REVOCATION_LAG_WARN_SECONDS = 300;

/**
 * The settings that bound how long a revoked or narrowed access keeps
 * working where no invalidation message arrives: the open-socket
 * re-validation interval and the access cache lifetime. Above five minutes
 * they are used as five minutes, and the operator is told.
 */
function revocationLagWarnings (config) {
  const warnings = [];
  const knobs = [
    ['oauth:clientRevokeCheckSeconds', 'open sockets keep a revoked or narrowed access'],
    ['caching:accessMaxAgeSeconds', 'a worker that missed an invalidation keeps serving a revoked or narrowed access']
  ];
  for (const [key, effect] of knobs) {
    const value = Number(config.get(key));
    if (Number.isFinite(value) && value > REVOCATION_LAG_WARN_SECONDS) {
      warnings.push(`'${key.replace(':', '.')}' is ${value} s, which would mean ${effect} for up to that long: ` +
        `${REVOCATION_LAG_WARN_SECONDS} s is used instead.`);
    }
  }
  return warnings;
}

/** Whether the configuration path `a` (segments) is `b`, holds it or is under it. */
function pathsOverlap (a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The boot checks, with the platform store's share: a value required here
 * that the store may hold and that no layer gives yet is deferred to the
 * store's load (`deferred.ts`); a value the boot cache gives never stops the
 * boot: when the checks fail while the cache scope holds values, the cached
 * keys under (or holding) a problem's path are left out and the checks run
 * again, then the whole cache, and only then do the problems (the files'
 * own) stop the boot.
 */
async function validateWithStore (store) {
  const deferred = require('../../components/business/src/platformConfig/deferred.ts');
  const run = async () => {
    deferred.resetDeferred();
    return await validate(store, { defer: deferred.deferrer(store), watch: deferred.cacheWatcher(store) });
  };
  let problems = await run();
  if (problems.length === 0) return problems;
  const bootCache = require('../../components/business/src/platformConfig/bootCache.ts');
  if (!bootCache.cacheInScope()) return problems;
  const paths = problems.map((p) => (p.path || []).map(String)).filter((p) => p.length > 0);
  const dropped = bootCache.dropCachedKeys(store, (key) => paths.some((p) => pathsOverlap(key.split('.'), p)), 'the boot checks refuse the configuration they give');
  if (dropped.length > 0) {
    problems = await run();
    if (problems.length === 0) return problems;
  }
  if (bootCache.clearCacheScope(store, 'the boot checks refuse the configuration they give').length > 0) problems = await run();
  return problems;
}

module.exports = {
  load: async function (store) {
    logger = getLogger('validate-config');
    for (const warning of collectWarnings(store)) {
      logger.warn(warning);
    }
    const problems = await validateWithStore(store);
    if (problems.length === 0) return;
    reportProblems(problems);
    process.exit(1);
  },
  validateWithStore,
  // Exported for unit testing — kept stable so [CV-REQ] / future tests can
  // exercise the validator without booting the boiler init lifecycle.
  validate,
  reportProblems,
  collectWarnings,
  checkRequiredWhen,
  checkOptionalSecrets,
  checkKeyRoot,
  checkDerivedServiceUrls,
  checkTrustedApps,
  bootRequiredValues,
  checkReturnOrigins,
  checkAuditOnUserDeleteMode,
  checkAuditChain,
  checkPlatformTrailFilter,
  checkPlatformTrailRetention,
  checkAccountTrailsRetention,
  checkEventDeletionRecordsRetention,
  checkDnsTopologyConsistency,
  checkDnsLessExplicit,
  checkPlatformEngineTopology,
  checkSeriesEngineDependency,
  checkSsoConfig,
  checkEmailVerificationGate,
  checkMergeLanguage,
  checkTemplateLinkHosts,
  checkEmailSwitches,
  checkMfaConfig,
  checkPasswordCheckLimit,
  checkHostedSites,
  checkAdminConfig,
  checkAdapterRoutes,
  checkClientMetadataDocuments,
  checkDeveloperConfig,
  checkClientSecretCache,
  checkTrustedProxies,
  checkWebhooks,
  checkIncompleteFields,
  checkIntegrityAlgorithm,
  checkAutoDeletion,
  checkErasureLedger,
  checkManagedStorageRetention,
  checkPgTimeLimits,
  checkAccountLimits,
  checkUserDataRootPersistence,
  bootCachePersistenceWarnings,
  checkCoreIdentity,
  checkPeerAuth,
  peerAuthWarnings,
  checkNodeCertDays,
  checkRaftTls,
  checkRqliteAuth,
  rqliteAuthWarnings,
  isMissingOrSentinel,
  weakSecretReason,
  MIN_SECRET_LENGTH,
  REQUIRED_WHEN,
  OPTIONAL_SECRET_PATHS,
  AUDIT_ON_USER_DELETE_MODES
};
