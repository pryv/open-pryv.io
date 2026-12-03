/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The platform-wide configuration keys the platform store may hold in this
 * release. A key outside `SCHEMA` cannot be written (API and CLI) and a row
 * of such a key is ignored when the store is read.
 *
 * Every key classified `platform` in `effectiveConfig/classification.ts` is
 * either in `SCHEMA` or listed in `NOT_IN_STORE` with the reason it stays in
 * the configuration files (a unit test checks it).
 */

/** What a key's `localCheck` reads: this core's own values (files, environment). */
export type LocalReader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/**
 * When a change applies: `live`, read at use, at once; `restart`, read by the
 * workers at boot, applied by a restart of the core's workers (one at a time,
 * `POST /system/admin/core/restart-workers`); `host-restart`, read by the
 * master process at boot, applied by a restart of the service on the host.
 */
export type AppliesAt = 'live' | 'restart' | 'host-restart';
export const APPLIES_AT: readonly AppliesAt[] = Object.freeze(['live', 'restart', 'host-restart']);

export type KeyDef = {
  /** JSON schema of the value (draft-04). */
  schema: Record<string, unknown>;
  appliesAt: AppliesAt;
  /**
   * A write needs a recent second factor (administrator session), and the
   * audit records and answers show a fingerprint, not the value.
   */
  sensitive: boolean;
  /**
   * A write needs a recent second factor (administrator session); the value
   * stays shown (a key with platform-wide reach whose value is public).
   */
  stepUp?: boolean;
  /**
   * The administration capability the key belongs to
   * (business/src/admin/capabilities.ts). A write needs `config:write` and,
   * for another capability, `<capability>:write` held at scope `platform`.
   */
  capability: string;
  /**
   * A write also needs the owner-only, platform-only permission
   * `config:security` (sign-in policy, allow-lists, keys that decide who
   * administers the platform). The admin key and the setup session hold it.
   */
  ownerOnly?: boolean;
  /**
   * Why a value the schema accepts cannot apply on this core (null: it can).
   * A row failing it is not loaded on that core, which keeps its local value;
   * the other cores load it. Reads this core's own values only.
   */
  localCheck?: (config: LocalReader, value: unknown) => string | null;
  /**
   * The problems the boot checks of the key's area find in a configuration
   * (`config.get` of the candidate: this core's values with the value written
   * applied). A write is refused when the candidate has a problem the current
   * configuration has not (`crossCheckProblems` in index.ts), so a value the
   * boot would refuse never reaches the store through the API.
   */
  crossCheck?: (config: { get: (key: string) => unknown }) => Promise<string[]>;
};

/** The problems of the administration configuration (portal keys), its module loaded at use (no import cycle). */
async function adminConfigProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeAdminConfig } = await import('../admin/config.ts');
  return describeAdminConfig(config).problems.map((p) => p.message);
}

export type SchemaMap = Readonly<Record<string, KeyDef>>;

// An http(s) URL: no whitespace, quotes, angle brackets nor backslash, no
// credentials (`@` before the path).
const URL_TAIL = '[^\\s"\'<>\\\\@/]+(/[^\\s"\'<>\\\\]*)?$';
const URL_VALUE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^https?://' + URL_TAIL });
const HTTPS_URL_VALUE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^https://' + URL_TAIL });

/**
 * The keys of the current batch: the service information (`/service/info`).
 * A key still needs a local value where the boot checks require one
 * (config-validation: name, home, support, terms, eventTypes); a row replaces
 * it once the core runs. `service.assets` is held by its leaf
 * (`service.assets.definitions`): an object value would merge with the local
 * one rather than replace it.
 *
 * `service.assets.definitions` (what every app's sign-in button and the auth
 * pages load) and `service.eventTypes` (the catalogue every core validates
 * events with) reach the whole platform: https only, and a write needs a
 * recent second factor.
 */
const SERVICE_KEYS: Record<string, KeyDef> = {
  // No control character (line breaks included).
  'service.name': { schema: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001f\\u007f]+$' }, appliesAt: 'live', sensitive: false, capability: 'config' },
  'service.home': { schema: URL_VALUE, appliesAt: 'live', sensitive: false, capability: 'config' },
  'service.support': { schema: URL_VALUE, appliesAt: 'live', sensitive: false, capability: 'config' },
  'service.terms': { schema: URL_VALUE, appliesAt: 'live', sensitive: false, capability: 'config' },
  // Read when the API methods are registered (api-server) and at boot (hfs-server):
  // /service/info shows a new value at once, the cores validate with it after a restart.
  'service.eventTypes': { schema: HTTPS_URL_VALUE, appliesAt: 'restart', sensitive: false, stepUp: true, capability: 'config' },
  'service.assets.definitions': { schema: HTTPS_URL_VALUE, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'config' }
};

/**
 * The OAuth client registration policy (`oauth.clientRegistration`), one
 * key per leaf, so a row replaces one setting and leaves the others to the
 * files. Read at use (oauth2 `clientRegistrationSettings`, at each
 * authorization and consent): a change applies at once. The policy decides
 * who may register clients and what a client of each level may obtain:
 * capability `oauthClients`, a write needs a recent second factor. Values
 * are the ones `describeClientRegistrationConfig` accepts (a unit test
 * checks it), so a row never makes the policy fail closed.
 *
 * Limits (`oauth.clientRegistration.limits`) stay in the files.
 */
export const CLIENT_REGISTRATION_LEVELS: readonly string[] = Object.freeze(['nonValidated', 'publisherValidated', 'appValidated']);
/** Highest `maxGrants` (oauth2 clientValidation.ts MAX_GRANTS_LIMIT, checked by a unit test). */
export const MAX_GRANTS_LIMIT = 100000;
// Scope tokens of RFC 6749 section 3.3 (no space, `"` nor `\`), one space between tokens.
const SCOPE_TOKEN = '[!#-\\[\\]-~]+';
const SCOPE_TEMPLATE_VALUE = Object.freeze({ type: 'string', minLength: 1, maxLength: 2000, pattern: '^' + SCOPE_TOKEN + '( ' + SCOPE_TOKEN + ')*$' });

/** Whether an OAuth extension serves registry clients on this core (its own files). */
function oauthExtensionConfigured (config: LocalReader): boolean {
  const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
  const path = read('customExtensions:oauthExtension');
  return typeof path === 'string' && path.trim() !== '';
}

/** Why a level's scope template cannot apply in this process, or null (see `setScopeTemplateChecker`). */
export type ScopeTemplateChecker = (level: string, value: unknown) => string | null;
let scopeTemplateChecker: ScopeTemplateChecker | null = null;

/**
 * Installed by oauth2 (clientValidation.ts, when it loads): the grammar of
 * the OAuth extension this process installed refuses a level's template. A
 * process that never loads it (the command-line tools), or has no extension,
 * cannot tell and applies the row.
 */
export function setScopeTemplateChecker (checker: ScopeTemplateChecker | null): void {
  scopeTemplateChecker = checker;
}

function scopeTemplateCheck (level: string): KeyDef['localCheck'] {
  return (_config, value) => scopeTemplateChecker == null ? null : scopeTemplateChecker(level, value);
}

const OAUTH = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'oauthClients', ...extra });

const OAUTH_KEYS: Record<string, KeyDef> = {
  'oauth.clientRegistration.mode': OAUTH({ enum: ['curated', 'delegated'] }, {
    // Developers register registry clients, which need an OAuth extension:
    // a core without one stays curated (it would refuse to boot with it in its files).
    localCheck: (config, value) => value === 'delegated' && !oauthExtensionConfigured(config)
      ? 'no OAuth extension serves registry clients on this core (customExtensions.oauthExtension): it stays curated'
      : null
  }),
  'oauth.clientRegistration.whoMayRegister': OAUTH({ enum: ['anyAccount', 'validatedPublishers'] }),
  ...Object.fromEntries(CLIENT_REGISTRATION_LEVELS.flatMap((level) => [
    ['oauth.clientRegistration.levels.' + level + '.consent', OAUTH({ enum: ['allow', 'testers', 'refuse'] })],
    ['oauth.clientRegistration.levels.' + level + '.scopeTemplate', OAUTH(SCOPE_TEMPLATE_VALUE, { localCheck: scopeTemplateCheck(level) })],
    ['oauth.clientRegistration.levels.' + level + '.maxGrants', OAUTH({ type: 'integer', minimum: 1, maximum: MAX_GRANTS_LIMIT })]
  ]))
};

/**
 * What the portal shows (`GET /system/portal/settings`, read at each call:
 * a change applies at once). Presentation only: every route still checks its
 * permission. Values are the ones `describeAdminConfig` accepts.
 */
// admin/portalDefaults.ts PORTAL_SPACES, admin/config.ts MODULE_ID_RE (checked by a unit test).
const PORTAL_SPACE_NAMES: readonly string[] = Object.freeze(['admin', 'developer']);
const MODULE_IDS_VALUE = Object.freeze({
  type: 'array',
  maxItems: 100,
  uniqueItems: true,
  items: { type: 'string', maxLength: 100, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' }
});
const PORTAL_KEYS: Record<string, KeyDef> = {
  'portal.spaces': {
    schema: { type: 'array', minItems: 1, maxItems: PORTAL_SPACE_NAMES.length, uniqueItems: true, items: { enum: [...PORTAL_SPACE_NAMES] } },
    appliesAt: 'live',
    sensitive: false,
    capability: 'config',
    crossCheck: adminConfigProblems
  },
  'portal.modules.disabled': { schema: MODULE_IDS_VALUE, appliesAt: 'live', sensitive: false, capability: 'config', crossCheck: adminConfigProblems },
  'portal.modules.order': { schema: MODULE_IDS_VALUE, appliesAt: 'live', sensitive: false, capability: 'config', crossCheck: adminConfigProblems }
};

/**
 * The user policy of the managed store (`managedStorage.userAccess.permissions`):
 * the stream permissions of the managed store the account holder gets, and
 * the most any access the holder creates may hold there. Read at use: a
 * change applies at once to every account. A list in Access-permission
 * format, stream permissions of `:_managed:` only; at use, a value that fails
 * the full check (an id naming the same stream twice) gives nothing.
 * Capability `managedStorage`, a write needs a recent second factor.
 */
// Stream ids inside the store follow the creation rule of the local store.
const MANAGED_STREAM_ID_VALUE = Object.freeze({ type: 'string', maxLength: 110, pattern: '^:_managed:[a-z0-9-]{0,100}$' });
const MANAGED_STORAGE_KEYS: Record<string, KeyDef> = {
  'managedStorage.userAccess.permissions': {
    schema: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'level'],
        properties: {
          streamId: MANAGED_STREAM_ID_VALUE,
          level: { enum: ['read', 'contribute', 'manage', 'create-only', 'none'] }
        }
      }
    },
    appliesAt: 'live',
    sensitive: false,
    stepUp: true,
    capability: 'managedStorage'
  }
};

export const SCHEMA: SchemaMap = Object.freeze({ ...SERVICE_KEYS, ...OAUTH_KEYS, ...PORTAL_KEYS, ...MANAGED_STORAGE_KEYS });

/**
 * The keys a boot check of this release requires a local value for
 * (config/plugins/config-validation.js, the service fields): a store row does
 * not lift the requirement, so their line stays in the files even when it
 * equals the row (see filesReport.ts).
 */
export const BOOT_REQUIRED_KEYS: readonly string[] = Object.freeze([
  'service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes'
]);

/**
 * Key names: dotted segments of letters, digits and `-`. No `_` nor `%`
 * (wildcards of the prefix listing of the store) and no `:` (the separator
 * of configuration paths).
 */
const KEY_NAME_RE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)*$/;
export const KEY_NAME_MAX_LENGTH = 200;

export function isValidKeyName (key: unknown): key is string {
  return typeof key === 'string' && key.length <= KEY_NAME_MAX_LENGTH && KEY_NAME_RE.test(key);
}

// --- keys classified `platform` that stay in the configuration files ---- //

const SECRET = 'secret: stays in the configuration files (no credential in the platform store)';
const SERVICE_OTHERS = 'not scheduled: the other service.* values (derived at boot, per core, or not editable yet)';
const BATCH_2 = 'later batch 2 (account policy): needs a per-core floor rule first';
const LEAF_KEYS = 'held by its leaf keys in the schema (an object row would merge with the local value); its other leaves stay in the files';
const BATCH_3 = 'later batch 3 (bulk policy)';
const BATCH_4 = 'later batch 4 (dns): decided with its batch';
const BATCH_5 = 'later batch 5 (custom.systemStreams): own decision';
const HOSTINGS = 'later: hostings, once the role scopes computed on it are released';
const UNSCHEDULED = 'not scheduled: no batch decided yet';
const DEVELOPER = 'not scheduled: developer space policy (terms, registration limits, audiences), in the configuration files for now';
const YAML_TOPOLOGY = 'YAML-only by decision: topology, read at boot before the platform store';
const YAML_PII = 'YAML-only by decision: read before the storages, a change needs a data migration';
const YAML_OWN_ROWS = 'YAML-only by decision: has its own platform-store rows (bin/observability.js)';
const YAML_PER_CORE = 'YAML-only by decision: tied to what each core serves, checked at boot';
const YAML_KEY_SCOPE = 'YAML-only by decision: governs the admin key itself, set on each core';
const YAML_CODE = 'YAML-only by decision: loads code at boot';
const YAML_SOURCE = 'YAML-only by decision: where the service information is fetched from at boot';
const YAML_PEER_AUTH = 'YAML-only by decision: governs core-to-core authentication, read at boot';
const YAML_STORE_ACCESS = 'YAML-only by decision: how a core reaches the platform store, read at boot before the platform store';
const YAML_MOUNT = 'YAML-only by decision: mounts the managed store at boot, on every core alike';
const LIST_ITEMS = 'held by the list key in the schema: its items are written with it, never one by one';

const GROUPS: ReadonlyArray<[string, readonly string[]]> = [
  [SECRET, [
    'invitationTokens', 'auth.adminAccessKey', 'auth.filesReadTokenSecret', 'services.mfa.methods.totp.secretsKey',
    'account.autoDeletion.transfer.identitySecretsKey', 'accountErasure.ledger.hmacKey', 'platform.piiHmacKey',
    'letsEncrypt.atRestKey', 'observability.otlp.headers', 'oauth.extensionOptions', 'custom.dataStores.*.settings'
  ]],
  [SECRET, ['cluster.peerKey']],
  [YAML_PEER_AUTH, ['cluster.peerAuth']],
  [SECRET, ['storages.engines.rqlite.auth.password']],
  [YAML_STORE_ACCESS, ['storages.engines.rqlite.auth.username']],
  [SERVICE_OTHERS, ['service.**']],
  [BATCH_2, [
    'auth.passwordComplexityMinCharCategories', 'auth.passwordComplexityMinLength', 'auth.passwordAgeMaxDays',
    'auth.passwordAgeMinDays', 'auth.passwordPreventReuseHistoryLength', 'auth.passwordAttempts.**',
    'auth.sessionMaxAge', 'services.mfa.mode'
  ]],
  [LEAF_KEYS, ['oauth.clientRegistration.**']],
  [BATCH_3, [
    'versioning.**', 'integrity.**', 'uploads.**', 'webhooks.**', 'accessTracking.**', 'user-account.**', 'updates.**',
    'audit.active',
    // When moved: `method`, `url`, `key`, `smtp.*`, `from.*`, every `*Template`,
    // `templatesRootDir` and `templateLinkHosts` must be ownerOnly with a
    // step-up, as the mail templates that carry a secret are: whoever writes
    // them decides where one-time secrets are sent.
    'services.email.*', 'services.email.from.**',
    'letsEncrypt.enabled', 'letsEncrypt.email', 'letsEncrypt.renewBeforeDays', 'letsEncrypt.staging'
  ]],
  [BATCH_4, ['dns.domain', 'dns.staticEntries.**']],
  [BATCH_5, ['custom.systemStreams.**']],
  [HOSTINGS, ['hostings.**']],
  [YAML_TOPOLOGY, ['dnsLess.**', 'portal.site', 'portal.url', 'portal.cors.allowedOrigins']],
  [YAML_PII, ['platform.piiMode', 'platform.piiAlgorithm']],
  [YAML_OWN_ROWS, [
    'observability.enabled', 'observability.provider', 'observability.appName', 'observability.logLevel',
    'observability.otlp.endpoint', 'observability.otlp.flushIntervalSeconds'
  ]],
  [YAML_PER_CORE, [
    'hostedSites', 'hostedSites.*.proxy', 'hostedSites.*.headers.**', 'hostedSites.*.frameAncestors', 'hostedSites.*.hsts',
    'hostedSites.*.forwardQuery',
    'adapterRoutes', 'adapterRoutes.*.paths'
  ]],
  [YAML_KEY_SCOPE, ['auth.adminAccessKeyScope']],
  [YAML_CODE, ['custom.dataStores', 'custom.dataStores.*.id', 'custom.dataStores.*.name', 'custom.dataStores.*.path']],
  [YAML_SOURCE, ['serviceInfoUrl']],
  [YAML_MOUNT, ['managedStorage.active']],
  [LIST_ITEMS, ['managedStorage.userAccess.permissions.**']],
  [DEVELOPER, ['oauth.developerTerms.**', 'oauth.clientRegistration.limits.**', 'oauth.clientRegistration.audiences']],
  [UNSCHEDULED, [
    'reporting.**', 'storages.contentIndexes.**',
    'auth.usernameChangeLimit', 'auth.trustedApps', 'auth.passwordResetPageURL', 'auth.passwordResetRequestMaxAge',
    'auth.emailVerificationPageURL',
    'services.mfa.active', 'services.mfa.defaultMethod', 'services.mfa.methods.totp.active', 'services.mfa.methods.totp.issuer',
    'services.mfa.methods.totp.digits', 'services.mfa.methods.totp.periodSeconds', 'services.mfa.methods.totp.driftSteps',
    'services.mfa.methods.sms.active', 'services.mfa.methods.sms.mode', 'services.mfa.methods.sms.contentKeys',
    'services.mfa.methods.sms.codeLength', 'services.mfa.methods.sms.codeTtlSeconds', 'services.mfa.methods.sms.sendLimits.**',
    'services.mfa.sessions.**', 'services.mfa.attempts.**', 'services.mfa.allowLoginWhenMethodInactive',
    'account.**', 'accountErasure.ledger.enabled', 'accountErasure.ledger.retentionDays', 'access.returnOrigins',
    'setup.codeTtlHours', 'setup.registrationWhilePending', 'portal.customCapabilities',
    'admin.session.ttlMinutes', 'admin.session.stepUpMinutes', 'admin.session.requireMfa',
    'audit.onUserDelete', 'managedStorage.onUserDelete', 'managedStorage.retentionDays',
    'oauth.**', 'sharedSecrets.**', 'delegation.**', 'cmc.**',
    'limits.account.**', 'limits.fields.**', 'limits.accesses.**', 'limits.events.maxAttachments', 'limits.events.maxContentBytes'
  ]]
];

/**
 * Patterns of `classification.ts` rules of scope `platform` that are not in
 * `SCHEMA`, with the reason. A pattern here covers the rule patterns it
 * matches (`oauth.**` covers every `oauth.` rule not listed on its own).
 */
export const NOT_IN_STORE: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  GROUPS.flatMap(([reason, patterns]) => patterns.map((p) => [p, reason]))
));
