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

import { DEFAULT_RETENTION_DAYS, describeErasureLedgerConfig } from '../erasureLedger/config.ts';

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
   * Why a write of the store may not replace the row in force (`current`,
   * undefined: no row) with `next` (undefined: the row deleted), or null.
   * Checked against the row as the write finds it (setEntry, unsetEntry; a
   * seed only inserts where no row is): the API answers 409
   * `platform-config-lengthen-only`. Lifted only by
   * `WriteOptions.allowShortening` (a command-line flag, never the API).
   */
  lengthenOnly?: (current: unknown, next: unknown) => string | null;
  /**
   * The problems the boot checks of the key's area find in a configuration
   * (`config.get` of the candidate: this core's values with the value written
   * applied). A write is refused when the candidate has a problem the current
   * configuration has not (`crossCheckProblems` in index.ts), so a value the
   * boot would refuse never reaches the store through the API. Checked again
   * at each load, on this core's own values: a row with a problem here is not
   * loaded on this core (`applyRows` in index.ts), so a row (written through a
   * core with other files, or straight into the store) never makes a core's
   * configuration invalid.
   */
  crossCheck?: (config: { get: (key: string) => unknown }) => Promise<string[]>;
  /**
   * The value decides which origins may call `/system` with an administrator
   * session: a write, or the removal of the row, after which this core would
   * no longer accept the origin of the request itself is refused
   * (`would-lock-out`).
   */
  portalOrigin?: boolean;
};

/** The problems of the administration configuration (portal keys), its module loaded at use (no import cycle). */
async function adminConfigProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeAdminConfig } = await import('../admin/config.ts');
  return describeAdminConfig(config).problems.map((p) => p.message);
}

/**
 * The problem of the page of `key`: a placeholder (`REPLACE`, `${VAR}`), which
 * the boot reads as missing, or an address no browser opens.
 */
function pageCheck (key: string): NonNullable<KeyDef['crossCheck']> {
  return async (config) => {
    const value = config.get(key.split('.').join(':'));
    if (value == null || value === '') return [];
    const { isMissingOrSentinel } = await import('../emails/mailCapability.ts');
    if (isMissingOrSentinel(value)) return [key + ' holds a placeholder, read as a missing value'];
    return isPageAddress(value) ? [] : [key + ' is not an absolute http(s) address a browser opens, without credentials'];
  };
}

function isPageAddress (value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/**
 * A consent page needs this core's `oauth.stateKey` (the boot refuses the page
 * without it) and goes in a `Location` header as it is written: ASCII only.
 */
async function consentUrlProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const url = config.get('oauth:consentUrl');
  if (typeof url !== 'string' || url === '') return [];
  const page = await pageCheck('oauth.consentUrl')(config);
  if (page.length > 0) return page;
  if (/[^\x21-\x7e]/.test(url)) return ['oauth.consentUrl holds a character that is not ASCII: percent-encode it'];
  const { isMissingOrSentinel } = await import('../emails/mailCapability.ts');
  const stateKey = config.get('oauth:stateKey');
  return typeof stateKey !== 'string' || isMissingOrSentinel(stateKey)
    ? ['oauth.consentUrl needs oauth.stateKey, which is not set in the files of this core']
    : [];
}

/** The problems of `access.returnOrigins`, its module loaded at use. */
async function returnOriginsProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeReturnOrigins } = await import('../auth/returnOrigins.ts');
  return describeReturnOrigins(config.get('access:returnOrigins')).problems;
}

export type SchemaMap = Readonly<Record<string, KeyDef>>;

// An http(s) URL: no whitespace nor control character, quotes, angle brackets
// nor backslash, no credentials (`@` before the path).
const CONTROL = '\\u0000-\\u001f\\u007f';
const URL_TAIL = '[^\\s' + CONTROL + '"\'<>\\\\@/]+(/[^\\s' + CONTROL + '"\'<>\\\\]*)?$';
const URL_VALUE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^https?://' + URL_TAIL });
const HTTPS_URL_VALUE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^https://' + URL_TAIL });
/** The same, or the empty string: none (a value, which replaces the files' one). */
const URL_OR_NONE_VALUE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^$|^https?://' + URL_TAIL });

// Hosts a logo may come from: `host`, or `host:port` for another port than
// 443, as a URL parser writes it (no scheme, path, trailing dot).
const LOGO_HOSTS_VALUE = Object.freeze({
  type: 'array',
  maxItems: 100,
  uniqueItems: true,
  items: { type: 'string', maxLength: 260, pattern: '^(?!.*:443$)[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?(:[0-9]{1,5})?$' }
});

/**
 * The service information keys (`/service/info`).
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
  'service.assets.definitions': { schema: HTTPS_URL_VALUE, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'config' },
  // The account app, where users sign in and manage their account: linked by
  // the portal, the apps and the auto-deletion mails (with the claim and
  // decline credentials of a transfer), so owner-only as the password pages.
  'service.account': { schema: URL_VALUE, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', crossCheck: pageCheck('service.account') }
};

/**
 * The sign-in pages and the addresses access requests may name, read at use
 * (a change applies at once). Where users type their password, or what
 * receives a one-time token in its address, and the allow-lists: owner-only,
 * with a recent second factor.
 * A row replaces the files' value; a core that keeps its own pins the key
 * (`platform.configStore.localOnly`).
 */
const SIGN_IN = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', ...extra });
const PAGE = (key: string): Record<string, KeyDef> => ({ [key]: SIGN_IN(URL_VALUE, { crossCheck: pageCheck(key) }) });

const SIGN_IN_KEYS: Record<string, KeyDef> = {
  ...PAGE('auth.passwordResetPageURL'),
  ...PAGE('auth.emailVerificationPageURL'),
  ...PAGE('access.defaultAuthUrl'),
  'access.trustedAuthUrls': SIGN_IN({ type: 'array', maxItems: 100, uniqueItems: true, items: URL_VALUE }),
  // No control character; the empty string binds no app.
  'access.returnOrigins': SIGN_IN({ type: 'string', maxLength: 20000, pattern: '^[^\\u0000-\\u001f\\u007f]*$' }, { crossCheck: returnOriginsProblems }),
  'access.logoHosts': SIGN_IN(LOGO_HOSTS_VALUE)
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
  ])),
  // The consent page, where grants are approved (the empty string turns the
  // authorization flow off), and the hosts a client's logo may come from: read
  // at use, at each request; owner-only.
  'oauth.consentUrl': OAUTH(URL_OR_NONE_VALUE, { ownerOnly: true, crossCheck: consentUrlProblems }),
  'oauth.logoHosts': OAUTH(LOGO_HOSTS_VALUE, { ownerOnly: true })
};

// admin/portalDefaults.ts PORTAL_SPACES, admin/config.ts MODULE_ID_RE, admin/capabilities.ts
// CUSTOM_CAPABILITY_RE and MAX_CUSTOM_CAPABILITIES (checked by a unit test).
const PORTAL_SPACE_NAMES: readonly string[] = Object.freeze(['admin', 'developer']);
const MODULE_IDS_VALUE = Object.freeze({
  type: 'array',
  maxItems: 100,
  uniqueItems: true,
  items: { type: 'string', maxLength: 100, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' }
});
const PORTAL_ORIGIN = (schema: Record<string, unknown>): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, portalOrigin: true, capability: 'config', crossCheck: adminConfigProblems });
/**
 * What the portal shows (`GET /system/portal/settings`, read at each call:
 * a change applies at once). Presentation only: every route still checks its
 * permission. Values are the ones `describeAdminConfig` accepts.
 *
 * Where the portal is (`portal.site`, `portal.url`, the empty string: none)
 * and the extra origins it may call from: read at each call of `/system`
 * (middleware/src/adminAuth.ts), never before the store is. Each adds an
 * origin administrator sessions are accepted from, and decides who may still
 * administer from a browser: owner-only, with a recent second factor and the
 * lockout guard (`portalOrigin`).
 */
const PORTAL_KEYS: Record<string, KeyDef> = {
  'portal.spaces': {
    schema: { type: 'array', minItems: 1, maxItems: PORTAL_SPACE_NAMES.length, uniqueItems: true, items: { enum: [...PORTAL_SPACE_NAMES] } },
    appliesAt: 'live',
    sensitive: false,
    capability: 'config',
    crossCheck: adminConfigProblems
  },
  'portal.modules.disabled': { schema: MODULE_IDS_VALUE, appliesAt: 'live', sensitive: false, capability: 'config', crossCheck: adminConfigProblems },
  'portal.modules.order': { schema: MODULE_IDS_VALUE, appliesAt: 'live', sensitive: false, capability: 'config', crossCheck: adminConfigProblems },
  'portal.site': PORTAL_ORIGIN({ type: 'string', maxLength: 63, pattern: '^$|^[a-z0-9]([a-z0-9-]*[a-z0-9])?$' }),
  // No credentials, query nor fragment.
  'portal.url': PORTAL_ORIGIN({ type: 'string', maxLength: 2048, pattern: '^$|^https?://[^\\s' + CONTROL + '"\'<>\\\\@/?#]+(/[^\\s' + CONTROL + '"\'<>\\\\?#]*)?$' }),
  // An origin as a browser sends it: lower case, no path.
  'portal.cors.allowedOrigins': PORTAL_ORIGIN({
    type: 'array',
    maxItems: 50,
    uniqueItems: true,
    items: { type: 'string', maxLength: 260, pattern: '^https?://[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:[0-9]{1,5})?$' }
  }),
  // Presentation only (no route reads them).
  'portal.customCapabilities': {
    schema: { type: 'array', maxItems: 50, uniqueItems: true, items: { type: 'string', maxLength: 42, pattern: '^x-[a-z0-9-]{1,40}$' } },
    appliesAt: 'live',
    sensitive: false,
    capability: 'config',
    crossCheck: adminConfigProblems
  }
};

// Stream ids inside the store follow the creation rule of the local store.
const MANAGED_STREAM_ID_VALUE = Object.freeze({ type: 'string', maxLength: 110, pattern: '^:_managed:[a-z0-9-]{0,100}$' });
/**
 * The user policy of the managed store (`managedStorage.userAccess.permissions`):
 * the stream permissions of the managed store the account holder gets, and
 * the most any access the holder creates may hold there. Read at use: a
 * change applies at once to every account. A list in Access-permission
 * format, stream permissions of `:_managed:` only; at use, a value that fails
 * the full check (an id naming the same stream twice) gives nothing.
 * Capability `managedStorage`, a write needs a recent second factor.
 */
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

/**
 * Data policy: what a deletion keeps, the limits of uploads and webhooks, the
 * account policy (emails, verification codes, auto-deletion), what an
 * erasure leaves behind. One key per leaf, so a row replaces one setting and
 * leaves the others to the files.
 *
 * Where a value decides what is kept of the data, what is deleted, or where
 * the core may call: owner-only, with a recent second factor (`GUARDED`).
 *
 * Left in the files (see `NOT_IN_STORE`): what governs the record of the
 * administrators' own acts or the proof of erasures (`audit.active`,
 * `audit.onUserDelete`, `accountErasure.ledger.enabled`; and the retention of
 * the platform trail, per core), what is read before the platform store
 * answers (`integrity.isActive.*`, `storages.contentIndexes`),
 * `integrity.algorithm` (a change re-hashes every stored checksum) and
 * `webhooks.allowedPrivateHosts` (opens a core's private network).
 */
const GUARDED = Object.freeze({ stepUp: true, ownerOnly: true });
const DATA = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, capability: 'config', ...extra });
const INT = (minimum: number, maximum: number) => Object.freeze({ type: 'integer', minimum, maximum });
const BOOL = Object.freeze({ type: 'boolean' });
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 36500;

/** The problems of the `webhooks` block (business/src/webhooks/destination.ts), its module loaded at use. */
async function webhooksProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeWebhooksConfig } = await import('../webhooks/destination.ts');
  return describeWebhooksConfig(config.get('webhooks')).problems.map((p) => p.message);
}

/**
 * The problems of `account.autoDeletion` with the facts it depends on (access
 * tracking, mail, the account app), as the boot checks it.
 */
async function autoDeletionProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeAutoDeletionConfig } = await import('../autoDeletion/config.ts');
  const { describeMailCapability, isMissingOrSentinel } = await import('../emails/mailCapability.ts');
  return describeAutoDeletionConfig(config.get('account:autoDeletion'), {
    accessTrackingActive: config.get('accessTracking:isActive') !== false,
    mailOk: describeMailCapability(config).ok,
    accountAppSet: !isMissingOrSentinel(config.get('service:account'))
  }).problems.map((p) => 'account.autoDeletion.' + p.path.slice(2).join('.') + ' ' + p.message);
}

/** The registration gate needs a complete mail configuration (the boot refuses it otherwise). */
async function registrationGateProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  if (config.get('account:emailVerification:requireAtRegistration') !== true) return [];
  const { describeMailCapability } = await import('../emails/mailCapability.ts');
  const capability = describeMailCapability(config);
  return capability.ok ? [] : ['account.emailVerification.requireAtRegistration needs a complete mail configuration on this core: ' + capability.problems.join('; ')];
}

/** The problems of `accountErasure.ledger`. */
async function erasureLedgerProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  return describeErasureLedgerConfig(config.get('accountErasure:ledger')).problems.map((p) => p.message);
}

/**
 * The erasure ledger's retention: every core purges the shared records with
 * its own value, so a row applies on a core only when it keeps the records at
 * least as long as that core's own value (files, else the default); 0 keeps
 * them forever. This is the load side, relative to each core's files (a row
 * put straight into the store, or written while no row was in force); the
 * write side refuses lowering or deleting the row in force
 * (`ledgerRetentionLengthenOnly`). Reads this core's own value.
 */
function ledgerRetentionCheck (config: LocalReader, value: unknown): string | null {
  const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
  const raw = read('accountErasure:ledger:retentionDays');
  const local = Number.isInteger(raw) && (raw as number) >= 0 ? raw as number : DEFAULT_RETENTION_DAYS;
  if (value === 0 || typeof value !== 'number') return null;
  if (local === 0) return 'this core keeps the erasure records forever (its own files): a row applies here only when it keeps them forever (0)';
  return value < local ? `this core keeps the erasure records ${local} days (its own files): a row applies here only when it keeps them at least as long` : null;
}

/**
 * The erasure ledger's retention in the store only lengthens: a write that
 * lowers the row in force, or deletes it, is refused (it would make every
 * core purge proof of erasures the row was keeping); 0 is forever, so 0 to a
 * number of days is a lowering. To shorten it: `bin/platform-config.js set`
 * or `unset` with `--shorten-ledger-retention`, from a core's shell (the
 * trust of its files; `WriteOptions.allowShortening`, never set by the API),
 * recorded in that core's platform trail. A malformed row (not loaded, so not
 * in force) may be replaced or deleted. Without a row, a value applies on a
 * core only when it is at least that core's own (`ledgerRetentionCheck`).
 */
const SHORTEN_FROM_SHELL = 'shorten it from a core\'s shell: bin/platform-config.js with --shorten-ledger-retention';
function ledgerRetentionLengthenOnly (current: unknown, next: unknown): string | null {
  if (current === undefined || !Number.isInteger(current) || (current as number) < 0) return null;
  const now = current as number;
  const inForce = now === 0 ? 'forever (0)' : now + ' days';
  if (next === undefined) return `the platform store keeps the erasure records ${inForce}: deleting the row would shorten the retention; a store write may only lengthen it (${SHORTEN_FROM_SHELL})`;
  if (next === 0 || (now !== 0 && (next as number) >= now)) return null;
  return `the platform store keeps the erasure records ${inForce}: ${String(next)} days would shorten the retention; a store write may only lengthen it (${SHORTEN_FROM_SHELL})`;
}

/**
 * The limits that keep the unauthenticated mail paths (registration codes,
 * address verification) from becoming a mail relay: written with a recent
 * second factor, and a row cannot turn them off (0 is refused at write and a
 * row of 0 is not loaded, the schema being checked at each load). The files
 * can still set 0. A cooldown below `MIN_COOLDOWN_MS` no longer slows a
 * script asking for codes, while 10 seconds still lets a person ask again
 * almost at once.
 */
const MIN_COOLDOWN_MS = 10000;
const ABUSE_LIMIT = (schema: Record<string, unknown>): KeyDef => DATA(schema, { stepUp: true });

const AUTO_DELETION = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  DATA(schema, { ...GUARDED, crossCheck: autoDeletionProblems, ...extra });

const DATA_POLICY_KEYS: Record<string, KeyDef> = {
  // Read by the local and managed stores at each update and deletion (the
  // mall's settings read the configuration at each access), and by
  // events.get for the deletion records: the next change applies it.
  'versioning.forceKeepHistory': DATA(BOOL, GUARDED),
  'versioning.deletionMode': DATA({ enum: ['keep-nothing', 'keep-authors', 'keep-everything'] }, GUARDED),
  // The JSON body parser and the attachment parser are built once per worker.
  'uploads.maxSizeMb': DATA(INT(1, 1024), { appliesAt: 'restart' }),
  'uploads.maxFiles': DATA(INT(1, 100), { appliesAt: 'restart' }),
  // Read at each call: `minIntervalMs` and `maxRetries` are stamped on the
  // webhooks created after the change, the others apply to the next call.
  'webhooks.minIntervalMs': DATA(INT(1000, DAY_MS)),
  'webhooks.maxRetries': DATA(INT(0, 100)),
  'webhooks.maxPerAccess': DATA(INT(0, 10000)),
  'webhooks.maxPerUser': DATA(INT(0, 100000)),
  'webhooks.maxScopes': DATA(INT(0, 1000)),
  'webhooks.requestTimeoutMs': DATA(INT(1000, 120000), { crossCheck: webhooksProblems }),
  // `webhooks.allowedPrivateHosts` stays in each core's files (NOT_IN_STORE).
  // The access-usage recorder is registered when the API methods are.
  'accessTracking.isActive': DATA(BOOL, { appliesAt: 'restart', ...GUARDED, crossCheck: autoDeletionProblems }),
  'user-account.delete': DATA({ type: 'array', maxItems: 2, uniqueItems: true, items: { enum: ['adminToken', 'personalToken'] } }, GUARDED),
  'updates.ignoreProtectedFields': DATA(BOOL),
  'auth.usernameChangeLimit': DATA(INT(0, 100), GUARDED),
  'managedStorage.onUserDelete': DATA({ enum: ['keep', 'erase'] }, { ...GUARDED, capability: 'managedStorage' }),
  'managedStorage.retentionDays': DATA(INT(1, MAX_DAYS), { ...GUARDED, capability: 'managedStorage' }),
  'accountErasure.ledger.retentionDays': DATA(INT(0, MAX_DAYS), { ...GUARDED, localCheck: ledgerRetentionCheck, lengthenOnly: ledgerRetentionLengthenOnly, crossCheck: erasureLedgerProblems }),
  'account.maxEmails': DATA(INT(1, 20)),
  'account.emailVerification.tokenMaxAgeMs': DATA(INT(60000, 30 * DAY_MS)),
  'account.emailVerification.resendCooldownMs': ABUSE_LIMIT(INT(MIN_COOLDOWN_MS, DAY_MS)),
  'account.emailVerification.codeMaxAttempts': DATA(INT(1, 20)),
  'account.emailVerification.codeFailuresPerDay': DATA(INT(1, 100)),
  'account.emailVerification.requireAtRegistration': DATA(BOOL, { stepUp: true, crossCheck: registrationGateProblems }),
  'account.emailVerification.registrationCodeMaxAgeMs': DATA(INT(60000, DAY_MS)),
  'account.emailVerification.registrationCodeMaxAttempts': DATA(INT(1, 20)),
  'account.emailVerification.registrationCodeResendCooldownMs': ABUSE_LIMIT(INT(MIN_COOLDOWN_MS, DAY_MS)),
  'account.emailVerification.registrationCodeDailyLimit': DATA(INT(1, 1000)),
  'account.emailVerification.registrationCodeFailuresPerDay': DATA(INT(1, 1000)),
  'account.emailVerification.registrationProofMaxAgeMs': DATA(INT(60000, DAY_MS)),
  'account.emailVerification.registrationCodesPerIpPerHour': ABUSE_LIMIT(INT(1, 10000)),
  'account.emailVerification.addressesPerAccountPerDay': ABUSE_LIMIT(INT(1, 1000)),
  // The storage-size job is scheduled when the workers start; 0 turns it off.
  'account.storageUsed.intervalHours': DATA(INT(0, 8760), { appliesAt: 'restart' }),
  // Auto-deletion: read at each pass of the sweep (and each request of the
  // account app), but the interval of the sweep, set when the workers start.
  // `inactivity.defaultDays` takes a number of days: "no preset" is the
  // removal of the row (the files' value) or the files' null.
  'account.autoDeletion.enabled': AUTO_DELETION(BOOL),
  'account.autoDeletion.dryRun': AUTO_DELETION(BOOL),
  'account.autoDeletion.inactivity.defaultDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  'account.autoDeletion.inactivity.minDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  'account.autoDeletion.inactivity.maxDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  'account.autoDeletion.inactivity.countAppUse': AUTO_DELETION(BOOL),
  'account.autoDeletion.userOverride': AUTO_DELETION(BOOL),
  'account.autoDeletion.allowUserOptOut': AUTO_DELETION(BOOL),
  'account.autoDeletion.date.minLeadDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  // Strictly decreasing: the cross-check says so.
  'account.autoDeletion.reminders.leadDays': AUTO_DELETION({ type: 'array', minItems: 1, maxItems: 20, items: INT(1, MAX_DAYS) }),
  'account.autoDeletion.reminders.minNoticeDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  'account.autoDeletion.sweepIntervalMs': AUTO_DELETION(INT(60000, 7 * DAY_MS), { appliesAt: 'restart' }),
  'account.autoDeletion.maxDeletionsPerPass': AUTO_DELETION(INT(0, 100000)),
  'account.autoDeletion.transfer.claimWindowDays': AUTO_DELETION(INT(1, MAX_DAYS))
};

export const SCHEMA: SchemaMap = Object.freeze({ ...SERVICE_KEYS, ...SIGN_IN_KEYS, ...OAUTH_KEYS, ...PORTAL_KEYS, ...MANAGED_STORAGE_KEYS, ...DATA_POLICY_KEYS });

/**
 * The keys a boot check of this release requires a local value for
 * (config/plugins/config-validation.js: the service fields, and the pages the
 * mails link to, required while those mails are on): a store row does not
 * lift the requirement, so their line stays in the files even when it equals
 * the row (see filesReport.ts).
 */
export const BOOT_REQUIRED_KEYS: readonly string[] = Object.freeze([
  'service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes',
  'auth.passwordResetPageURL', 'auth.emailVerificationPageURL'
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
const YAML_EVIDENCE = 'YAML-only by decision: governs the record of the administrators\' own acts or the proof of erasures; a row written by an administration session could weaken it on every core';
const YAML_PRIVATE_NETWORK = 'YAML-only by decision: opens a core\'s private network (instance metadata included) to the calls the core makes; each core\'s network differs, and a row written by an administration session would open it on every core';
const YAML_REHASH = 'YAML-only by decision: changes how every stored checksum is computed (needs a migration), set on every core alike';
const BEFORE_STORE = 'not in the store: read when the storages start, before the platform store answers (needs the boot cache, later)';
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
  [LEAF_KEYS, [
    'oauth.clientRegistration.**', 'versioning.**', 'uploads.**', 'webhooks.**', 'accessTracking.**', 'user-account.**',
    'updates.**', 'account.**'
  ]],
  [YAML_EVIDENCE, ['audit.active', 'audit.onUserDelete', 'accountErasure.ledger.enabled']],
  [YAML_PRIVATE_NETWORK, ['webhooks.allowedPrivateHosts']],
  [YAML_REHASH, ['integrity.algorithm']],
  [BEFORE_STORE, ['integrity.**', 'storages.contentIndexes.**']],
  [BATCH_3, [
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
  [YAML_TOPOLOGY, ['dnsLess.**']],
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
    'reporting.**',
    'auth.trustedApps', 'auth.passwordResetRequestMaxAge',
    'services.mfa.active', 'services.mfa.defaultMethod', 'services.mfa.methods.totp.active', 'services.mfa.methods.totp.issuer',
    'services.mfa.methods.totp.digits', 'services.mfa.methods.totp.periodSeconds', 'services.mfa.methods.totp.driftSteps',
    'services.mfa.methods.sms.active', 'services.mfa.methods.sms.mode', 'services.mfa.methods.sms.contentKeys',
    'services.mfa.methods.sms.codeLength', 'services.mfa.methods.sms.codeTtlSeconds', 'services.mfa.methods.sms.sendLimits.**',
    'services.mfa.sessions.**', 'services.mfa.attempts.**', 'services.mfa.allowLoginWhenMethodInactive',
    'setup.codeTtlHours', 'setup.registrationWhilePending',
    'admin.session.ttlMinutes', 'admin.session.stepUpMinutes', 'admin.session.requireMfa',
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
