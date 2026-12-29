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
import { parseTrustedApps } from '../auth/trustedApps.ts';
import { HOSTING_DOMAINS } from '../emails/sensitiveTemplates.ts';
import { describeHostings } from '../admin/scopes.ts';
import { checkTrustedProxiesConfig } from 'middleware/src/clientIp.ts';
import { signingKeysProblems } from 'oauth2/src/signingKeys.ts';
import { unenforceableQuotas, LOCAL_USAGE_METHODS, ACCOUNT_LIMIT_DEFAULTS } from '../limits/accountLimits.ts';
import type { AccountLimits } from '../limits/accountLimits.ts';
import { cacheFilePath } from './cachePath.ts';
import {
  HOSTED_SITES_VALUE, ADAPTER_ROUTES_VALUE, hostedSitesRowProblem, hostedSitesRowProblems, adapterRoutesRowProblem,
  adapterRoutesLocalCheck, adapterRoutesRowProblems
} from './siteRows.ts';

/**
 * The local data store module of this process, once the storages started
 * (`setDataStoreProbe`, called by the platform configuration's boot step):
 * what the account quotas' local check asks whether this core can count them.
 */
let dataStoreProbe: (() => unknown) | null = null;
/**
 * What the quotas' local check answers before the data store started (the
 * boot cache is read at the start of each process): not a refusal, the
 * entry waits (bootCache.ts `applyWaitingEntries`).
 */
export const DATA_STORE_NOT_STARTED = 'this core\'s data store is not started yet: the quota applies once the platform store is loaded';
export function setDataStoreProbe (probe: (() => unknown) | null): void {
  dataStoreProbe = probe;
}

/** What a key's `localCheck` reads: this core's own values (files, environment). */
export type LocalReader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/**
 * The order of a sign-in policy key (`KeyDef.floor`): which of two values is
 * the stricter one. `higher`: a higher number; `lower`: a lower one, and with
 * `zeroIsOff` a 0 switches the rule off (the laxest value); `true` / `false`:
 * that boolean.
 */
export type FloorOrder =
  | { stricter: 'higher' }
  | { stricter: 'lower'; zeroIsOff?: boolean }
  | { stricter: true }
  | { stricter: false };

/**
 * Rank of `value` under `order`: a higher rank is stricter. null: the value
 * has no place in the order (another type, a negative or non-finite number).
 * For a row (a value of the schema); an operator's value is first read as
 * the readers read it (`operatorValue`).
 */
export function floorRank (order: FloorOrder, value: unknown): number | null {
  if (typeof order.stricter === 'boolean') {
    if (typeof value !== 'boolean') return null;
    return value === order.stricter ? 1 : 0;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (order.stricter === 'higher') return value;
  if (value === 0 && order.zeroIsOff === true) return -Infinity;
  return -value;
}

/**
 * The value the readers of this core use for `value`, set by its operator
 * for a key of order `order`, when the key has no reader of its own
 * (`KeyDef.floorRead`): a number written as text (`'12'`) is that number
 * (the readers compare it as one, or call `Number()`), `'true'` / `'false'`
 * the boolean. Anything else is left as it is (and may have no rank).
 */
export function operatorValue (order: FloorOrder, value: unknown, read?: (value: unknown) => unknown): unknown {
  if (read != null) return read(value);
  if (typeof order.stricter === 'boolean') return value === 'true' ? true : value === 'false' ? false : value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return value;
}

/**
 * Readers of the keys whose readers fall back on a default of their own.
 * `count`: `auth/passwordAttempts.ts` `countOr` and `mfa/index.ts`
 * `mergeCounts` (unset or '' is the default, else `Number()`, floored, when
 * finite and not negative, else the default); `zeroIsDefault` adds the
 * `|| default` of `perIp.windowSeconds`. `lifetime`: the storages'
 * `resolveMaxAge` (a positive number, else the engine's default: a text is
 * not read as a number, 0 is the default). `minutes`: `admin/config.ts`
 * `asNumber` (unset or '' is the default, a text is `Number()`).
 */
const countRead = (fallback: number, zeroIsDefault = false) => (value: unknown): unknown => {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const out = Math.floor(n);
  return zeroIsDefault && out === 0 ? fallback : out;
};
const lifetimeRead = (fallback: number) => (value: unknown): unknown =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
const minutesRead = (fallback: number) => (value: unknown): unknown =>
  value == null || value === '' ? fallback : typeof value === 'string' ? Number(value) : value;

/**
 * The defaults the release ships for the limiters, the lifetimes and the
 * administrator sessions (`config/default-config.yml`, and the fallbacks of
 * their readers, which equal them: a unit test checks both). A store row of
 * a limiter is never laxer than its default.
 */
export const SHIPPED_POLICY_DEFAULTS: Readonly<Record<string, number>> = Object.freeze({
  'auth.passwordAttempts.freeFailures': 5,
  'auth.passwordAttempts.baseSeconds': 2,
  'auth.passwordAttempts.maxSeconds': 300,
  'auth.passwordAttempts.windowSeconds': 900,
  'auth.passwordAttempts.perIp.maxFailures': 30,
  'auth.passwordAttempts.perIp.windowSeconds': 900,
  'services.mfa.attempts.perSession': 5,
  'services.mfa.attempts.perAccountWindowSeconds': 900,
  'services.mfa.attempts.backoff.freeFailures': 3,
  'services.mfa.attempts.backoff.baseSeconds': 2,
  'services.mfa.attempts.backoff.maxSeconds': 300,
  'auth.sessionMaxAge': 14 * 24 * 3600 * 1000,
  'auth.passwordResetRequestMaxAge': 3600 * 1000,
  'admin.session.ttlMinutes': 60,
  'admin.session.stepUpMinutes': 5
});

/**
 * When a change applies: `live`, read at use, at once; `restart`, read by the
 * workers at boot, applied by a restart of the core's workers (one at a time,
 * `POST /system/admin/core/restart-workers`); `host-restart`, read by the
 * master process at boot, applied by a restart of the service on the host.
 */
export type AppliesAt = 'live' | 'restart' | 'host-restart';
export const APPLIES_AT: readonly AppliesAt[] = Object.freeze(['live', 'restart', 'host-restart']);

/** The value a `crossCheck` judges, with a reader of this core's own values (no row of the store). */
export type CrossCheckCandidate = { value: unknown; own: (path: string) => unknown };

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
   * configuration invalid. `candidate` (given when a value is judged, never
   * for the configuration as it is): the value, and a reader of this core's
   * own values (its files, without the row in force).
   */
  crossCheck?: (config: { get: (key: string) => unknown }, candidate?: CrossCheckCandidate) => Promise<string[]>;
  /**
   * The value decides which origins may call `/system` with an administrator
   * session: a write, or the removal of the row, after which this core would
   * no longer accept the origin of the request itself is refused
   * (`would-lock-out`).
   */
  portalOrigin?: boolean;
  /**
   * A sign-in policy key whose value this core's operator may hold as a
   * minimum: a row laxer than the value the operator set for this core (any
   * configuration layer but the platform store and the defaults the release
   * ships) is not applied here (reason `floor`), the core keeps its own; a
   * row at least as strict applies. `operatorLocal` and `rowNotApplied` in
   * index.ts. Not the rule of `letsEncrypt.enabled` (its `localCheck`, files
   * or the default) nor of the erasure ledger's retention (its `localCheck`
   * and `lengthenOnly`, the default counted as a floor).
   */
  floor?: FloorOrder;
  /**
   * How the readers of this core read an operator value of a `floor` key
   * (`operatorValue`), when they fall back on a default of their own. An
   * operator value that still has no rank keeps every row out on this core
   * (reason `floor`, "file value not comparable").
   */
  floorRead?: (value: unknown) => unknown;
  /**
   * What the JSON schema cannot say about a value (null: nothing). Part of
   * `valueErrors`: checked at write, at each load and at the seed, like the
   * schema.
   */
  valueCheck?: (value: unknown) => string | null;
  /**
   * The value decides whether administrators need a second factor
   * (`adminMfaRequired`): a write of it (a row holds the strict value only)
   * by an administrator session that did not pass one is refused
   * (`would-lock-out`), whatever this core reads.
   */
  adminMfa?: boolean;
  /**
   * The row's object value replaces the whole value of the lower layers (the
   * files, the environment), never merged with it: a part the row leaves out
   * is gone, not read from the files (an atomic path of the platform-store
   * scope, see boiler's `replaceScopeConfig`). Without it an object row merges
   * with the local value (hence the keys held by their leaves).
   */
  replaces?: boolean;
  /**
   * A key of `SCHEMA` (a platform row) that may also have a row of one core
   * (`core-config/<coreId>/<key>`), which that core applies over the
   * platform row. Never with `floor` (a per-core value of a sign-in policy
   * is a pin, and pins stay in the files: a unit test checks it).
   */
  perCore?: boolean;
  /**
   * A key of `CORE_SCHEMA` whose row decides which scoped administrator
   * grants cover the core (`core.hosting`): written only with
   * `config:security` held at scope platform and a recent second factor,
   * never through a grant scoped to the core.
   */
  platformScope?: boolean;
  /**
   * A key whose row may only keep something at least as long as this core's
   * own value (its `localCheck`, which reads the files, else the default): a
   * write the `localCheck` refuses on the core that writes it is refused (409
   * `platform-config-lengthen-only`), and such a row put straight into the
   * store, or written through a core with other files, is not loaded (the
   * `localCheck` at each load). Removing the row is accepted: the core's own
   * value applies again. A key of `CORE_SCHEMA` (a row of one core) or of
   * `SCHEMA` (a platform row, checked on each core).
   */
  lengthenOnlyLocal?: boolean;
  /**
   * Read before the platform store answers (when the storages start, when the
   * logger is set up): a row applies there only through the boot cache
   * (`bootCache.ts`), which every process reads at its start. A change applies
   * at the next start of the processes that read it (`appliesAt`); the master
   * reads the cache its previous run wrote, so a change made while the core
   * was down asks one more restart of the service (`[platform-config-early]`).
   */
  early?: boolean;
  /**
   * A credential: the row holds it sealed (`platformConfig/secrets.ts`), no
   * route answers it (a fingerprint instead), written by the owner with a
   * recent second factor (so with `sensitive`, `ownerOnly` and `stepUp`: a
   * unit test checks it). `boundTo`: the keys of the same family that say
   * where the credential is sent (a host, a port, a URL): their values are
   * sealed beside it, and a core whose own destination differs does not apply
   * it (`secret-destination`); those keys are owner-only with a second factor.
   * Changing `boundTo` of a key in a later release changes the set of values
   * compared: every row of that key stored before then reads
   * `secret-destination` until its credential is entered again.
   * A secret key has no floor order, `floorRead`, `localCheck` nor
   * `lengthenOnlyLocal` (their messages quote values; a unit test checks it).
   */
  secret?: true | { boundTo: readonly string[] };
};

/** The destination keys of a secret key (`KeyDef.secret`), or null when the key is not a secret. */
export function secretOf (def: KeyDef | null | undefined): { boundTo: readonly string[] } | null {
  if (def?.secret == null) return null;
  return def.secret === true ? { boundTo: [] } : { boundTo: def.secret.boundTo };
}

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
 * The limits and audiences of the developer space: `OAUTH_REMAINDER_KEYS`.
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
 * `audit.onUserDelete`, `audit.chain.active` and its checkpoint periods, `accountErasure.ledger.enabled`;
 * the retention of the platform trail and the checkpoint key and anchor, per core),
 * `storages.contentIndexes` (reconciled when each process starts the storages,
 * before the platform store answers),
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
  // Read at each pass of the purge (business/src/events/deletionRecordsPurge.ts); 0 keeps them.
  // A row only keeps them at least as long as a core's own files (written, and loaded).
  'versioning.deletionRecords.retentionDays': DATA(INT(0, MAX_DAYS), { ...GUARDED, localCheck: eventDeletionRecordsRetentionCheck, lengthenOnlyLocal: true }),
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
  'account.autoDeletion.transfer.claimWindowDays': AUTO_DELETION(INT(1, MAX_DAYS)),
  // Days a due account stays suspended (locked) before its erasure; 0: erased
  // at the deadline. Read by the sweep at each pass and by the lock at each
  // access expansion.
  'account.autoDeletion.suspension.graceDays': AUTO_DELETION(INT(0, 365))
};

/**
 * The mail switches (`services.email.enabled` and one `send<Kind>` per mail
 * class of `emails/mailCapability.ts` MAIL_KINDS, checked by a unit test),
 * the hourly breaker, the template names and the hosts a template printing a
 * secret may link to. Read at each send (the senders read `services.email`
 * per call): a change applies at once. The sender (`from`) is given to the
 * in-process mail component when a worker sends its first mail: it applies
 * after a restart of the workers.
 *
 * Left in the files (see `NOT_IN_STORE`): the transport's method and merge
 * language (the transport's address and credentials are rows of each core,
 * `CORE_SCHEMA`, the credentials sealed);
 * `templatesRootDir` (a local folder); `defaultLang` (also captured by the
 * mail component and read by the master's boot check).
 *
 * Who writes a template name, the sender or the hosts decides where the
 * one-time secrets the mails carry are sent: owner-only, with a recent second
 * factor. A switch turns a class of mails off (password reset included) or
 * on (which needs the page it links to): a recent second factor, and the
 * boot checks of the mail area at write and at load.
 */
export const MAIL_SWITCH_KINDS: readonly string[] = Object.freeze([
  'welcome', 'resetPassword', 'verifyEmail', 'mfaChange', 'externalIdReleased', 'accountDeletionScheduled',
  'accountDeletionReminder', 'accountDeletionBlocked', 'accountSuspended', 'accountTransferNamed', 'accountTransferClaim',
  'accountTransferStarted', 'accountTransferCancelled', 'accountTransferLapsed', 'accountTransferCompleted',
  'oauthReviewDecision'
]);
export const MAIL_TEMPLATE_KEYS: readonly string[] = Object.freeze([
  'welcomeTemplate', 'resetPasswordTemplate', 'verifyEmailTemplate', 'emailChallengeTemplate', 'mfaChangeTemplate',
  'externalIdReleasedTemplate', 'accountDeletionScheduledTemplate', 'accountDeletionReminderTemplate',
  'accountDeletionBlockedTemplate', 'accountSuspendedTemplate', 'accountTransferNamedTemplate', 'accountTransferClaimTemplate',
  'accountTransferStartedTemplate', 'accountTransferCancelledTemplate', 'accountTransferLapsedTemplate',
  'accountTransferCompletedTemplate', 'oauthReviewDecisionTemplate'
]);

/**
 * The boot checks the mail switches feed: the page a switched-on mail links
 * to (config-validation REQUIRED_WHEN), the registration gate and
 * auto-deletion, which need mail.
 */
async function mailSwitchProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { isMailKindSwitchedOnInConfig, isMissingOrSentinel } = await import('../emails/mailCapability.ts');
  const problems: string[] = [];
  if (isMailKindSwitchedOnInConfig(config, 'resetPassword') && isMissingOrSentinel(config.get('auth:passwordResetPageURL'))) {
    problems.push('the password-reset mail needs auth.passwordResetPageURL, which this core does not have');
  }
  // Whatever the switch's source (the boot asks the page only of a switch the
  // operator set): the configuration before the write and the candidate are
  // read alike, and only the problems a write adds are refused.
  if (isMailKindSwitchedOnInConfig(config, 'verifyEmail') && isMissingOrSentinel(config.get('auth:emailVerificationPageURL'))) {
    problems.push('the email-verification mail needs auth.emailVerificationPageURL, which this core does not have');
  }
  return [...problems, ...await registrationGateProblems(config), ...await autoDeletionProblems(config)];
}

/** The problems of `services.email.templateLinkHosts` (the boot check), its module loaded at use. */
async function templateLinkHostsCheck (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { templateLinkHostsProblems } = await import('../emails/sensitiveTemplates.ts');
  return templateLinkHostsProblems(config);
}

const MAIL = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, capability: 'config', ...extra });
const MAIL_SWITCH = MAIL(BOOL, { stepUp: true, crossCheck: mailSwitchProblems });
// A template name: no `.` (it is a path segment of the mail-service URL) nor `/`.
const TEMPLATE_NAME_VALUE = Object.freeze({ type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$' });

const MAIL_KEYS: Record<string, KeyDef> = {
  'services.email.enabled': MAIL_SWITCH,
  ...Object.fromEntries(MAIL_SWITCH_KINDS.map((kind) => ['services.email.send' + kind.charAt(0).toUpperCase() + kind.slice(1), MAIL_SWITCH])),
  // A breaker a row cannot turn off (0 is the files' "off").
  'services.email.maxPerHour': MAIL(INT(1, 100000), { stepUp: true }),
  ...Object.fromEntries(MAIL_TEMPLATE_KEYS.map((key) => ['services.email.' + key, MAIL(TEMPLATE_NAME_VALUE, GUARDED)])),
  'services.email.templateLinkHosts': MAIL({
    type: 'array',
    maxItems: 100,
    uniqueItems: true,
    items: { type: 'string', maxLength: 255, pattern: '^[^\\s' + CONTROL + '/@:]+$' }
  }, { ...GUARDED, crossCheck: templateLinkHostsCheck }),
  // A row of a core may hold them too (a region that sends from its own address sets it on its cores).
  // Live: read at each send (the in-process mail component is started again when the sender changes, api-server mailing.ts).
  'services.email.from.name': MAIL({ type: 'string', maxLength: 200, pattern: '^[^' + CONTROL + '<>"]*$' }, { ...GUARDED, perCore: true }),
  'services.email.from.address': MAIL({ type: 'string', maxLength: 254, pattern: '^[^\\s' + CONTROL + '<>"@]+@[^\\s' + CONTROL + '<>"@]+$' }, { ...GUARDED, perCore: true })
};

/**
 * Let's Encrypt: whether certificates are obtained and renewed, the ACME
 * account contact, when to renew and whether the staging CA is used. The
 * master builds its certificate orchestrator from them and builds it again
 * when one changes (`acme/acmeSwitch.ts`, on each load of the scope): a
 * change applies on every core at its next check. The other readers (the
 * `certs` capability, the CAA guard of the DNS records, the generated SOA)
 * read at use.
 *
 * The CA account is kept per ACME directory (staging and production each
 * have their own): flipping `staging` uses, or creates, the account of the
 * other directory. A change of `email` updates the contact of the account at
 * the CA when the orchestrator is rebuilt on the core that renews
 * (`letsEncrypt.certRenewer: true`). Nothing is issued unless one core's
 * files set `certRenewer: true`; the other cores only write to disk the
 * certificate it stores.
 *
 * Left in the files: `atRestKey` (secret), `certRenewer`, `tlsDir`,
 * `onRotateScript`, `directoryUrl` (per core).
 *
 * `enabled` and `staging` (a staging certificate is not trusted by browsers)
 * are owner-only with a recent second factor. The files are a floor for
 * `enabled`: `true` does not apply on a core whose files hold no usable
 * `letsEncrypt.atRestKey`, and `false` does not apply on a core whose files
 * say `true` (that core keeps its certificates renewed).
 */
function enabledCheck (config: LocalReader, value: unknown): string | null {
  const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
  if (value === false) {
    return read('letsEncrypt:enabled') === true
      ? 'letsEncrypt.enabled is true in the files of this core: a row may turn certificates on, not off, where the files turn them on (this core keeps renewing them)'
      : null;
  }
  if (value !== true) return null;
  const key = read('letsEncrypt:atRestKey');
  if (typeof key !== 'string' || key === '' || key === 'REPLACE ME' || Buffer.from(key, 'base64').length !== 32) {
    return 'letsEncrypt.atRestKey (base64 of 32 bytes) is not set in the files of this core: certificates cannot be stored here';
  }
  return null;
}

const CERTS = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, stepUp: true, capability: 'config', ...extra });
const LETS_ENCRYPT_KEYS: Record<string, KeyDef> = {
  'letsEncrypt.enabled': CERTS(BOOL, { ownerOnly: true, localCheck: enabledCheck }),
  'letsEncrypt.email': CERTS({ type: 'string', maxLength: 254, pattern: '^[^\\s' + CONTROL + '<>"@]+@[^\\s' + CONTROL + '<>"@]+$' }),
  // Let's Encrypt certificates last 90 days; a week at least leaves time for failed attempts (the files may set less).
  'letsEncrypt.renewBeforeDays': CERTS(INT(7, 60)),
  'letsEncrypt.staging': CERTS(BOOL, { ownerOnly: true })
};

/**
 * OAuth: the platform's token lifetimes and refresh graces, the developer
 * space policy (terms, limits, audiences) and the client metadata documents
 * (`oauth.clientMetadataDocuments`, one key per leaf). Read at use: a change
 * applies at once (a lifetime to the tokens issued after it; a metadata
 * client's template to the rows fetched after it).
 *
 * Owner-only with a recent second factor: the lifetimes (how long a token
 * works), the audiences a developer's application may name, and the
 * metadata documents (what the core fetches, which clients reach the consent
 * screen and what they may be granted). The other keys: a recent second factor.
 *
 * Left in the files (see `NOT_IN_STORE`): `issuer` and `perUserIssuer` (a
 * change ends refresh chains, and the discovery document keeps the files'
 * issuer), `refreshTokenAbsoluteTTL` (it also bounds how long revocations
 * are kept), `dpop.*` and `clientRevokeCheckSeconds` (read once by the HFS
 * worker and the socket server), `extensionHookTimeoutMs` (read when the
 * routes mount, before the store), `audienceBoundSessions` (per core),
 * `grantTypesSupported` (advertised only), the metadata client's `scope`
 * (checked against the OAuth extension's grammar when the routes mount only)
 * and `allowedAudiences` (may name each core's own address).
 */
async function developerProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeDeveloperConfig } = await import('oauth2/src/developer/config.ts');
  return describeDeveloperConfig(config).problems.map((p) => p.message);
}

async function clientMetadataProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeClientMetadataConfig } = await import('oauth2/src/clientMetadataConfig.ts');
  return describeClientMetadataConfig(config.get('oauth:clientMetadataDocuments')).problems;
}

const OAUTH_GUARDED = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef => OAUTH(schema, { ownerOnly: true, ...extra });
// `host` or `host:port`, lower case, `*.` for one more label (clientMetadataConfig.ts hostEntryProblem).
const METADATA_HOSTS_VALUE = Object.freeze({
  type: 'array',
  maxItems: 100,
  uniqueItems: true,
  items: { type: 'string', maxLength: 260, pattern: '^(\\*\\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$' }
});
const SHORT_LIST = (max: number, items: Record<string, unknown>) => Object.freeze({ type: 'array', maxItems: max, uniqueItems: true, items });
const METADATA = (schema: Record<string, unknown>) => OAUTH_GUARDED(schema, { crossCheck: clientMetadataProblems });
const METADATA_KEYS: Record<string, KeyDef> = {
  'oauth.clientMetadataDocuments.mode': METADATA({ enum: ['off', 'allowList', 'any'] }),
  'oauth.clientMetadataDocuments.allowedHosts': METADATA(METADATA_HOSTS_VALUE),
  'oauth.clientMetadataDocuments.deniedHosts': METADATA(METADATA_HOSTS_VALUE),
  // clientMetadataConfig.ts NUMBER_BOUNDS (checked by a unit test).
  'oauth.clientMetadataDocuments.cacheSeconds': METADATA(INT(1, 30 * 24 * 3600)),
  'oauth.clientMetadataDocuments.staleGraceSeconds': METADATA(INT(0, 30 * 24 * 3600)),
  'oauth.clientMetadataDocuments.negativeCacheSeconds': METADATA(INT(0, 24 * 3600)),
  'oauth.clientMetadataDocuments.fetchTimeoutMs': METADATA(INT(1, 60000)),
  'oauth.clientMetadataDocuments.maxDocumentBytes': METADATA(INT(256, 1024 * 1024)),
  'oauth.clientMetadataDocuments.fetchesPerMinute': METADATA(INT(1, 100000)),
  'oauth.clientMetadataDocuments.newClientsPerMinute': METADATA(INT(1, 100000)),
  'oauth.clientMetadataDocuments.unconsentedRowSeconds': METADATA(INT(600, 30 * 24 * 3600)),
  'oauth.clientMetadataDocuments.authMethods': METADATA(SHORT_LIST(2, { enum: ['none', 'private_key_jwt'] })),
  'oauth.clientMetadataDocuments.client.launchTypes': METADATA(SHORT_LIST(20, { type: 'string', maxLength: 100, pattern: '^[A-Za-z0-9._-]+$' })),
  'oauth.clientMetadataDocuments.client.subjectType': METADATA({ enum: ['pairwise', 'public'] }),
  'oauth.clientMetadataDocuments.client.maxEntries': METADATA(INT(1, 1000)),
  'oauth.clientMetadataDocuments.client.offlineAccessAllowed': METADATA(BOOL),
  'oauth.clientMetadataDocuments.client.accessTokenTTL': METADATA(INT(60, 86400)),
  'oauth.clientMetadataDocuments.client.refreshTokenTTL': METADATA(INT(3600, 365 * 24 * 3600)),
  'oauth.clientMetadataDocuments.client.refreshTokenAbsoluteTTL': METADATA(INT(3600, 365 * 24 * 3600)),
  'oauth.clientMetadataDocuments.client.regions': METADATA(SHORT_LIST(100, { type: 'string', maxLength: 100, pattern: '^[A-Za-z0-9._-]+$' }))
};

const OAUTH_REMAINDER_KEYS: Record<string, KeyDef> = {
  'oauth.accessTokenTTL': OAUTH_GUARDED(INT(60, 86400)),
  'oauth.refreshTokenTTL': OAUTH_GUARDED(INT(3600, 365 * 24 * 3600)),
  'oauth.refreshReuseGraceSeconds': OAUTH(INT(0, 60)),
  'oauth.refreshRetireGraceSeconds': OAUTH(INT(0, 3600)),
  // responseHooks.ts MAX_ID_TOKEN_TTL.
  'oauth.idTokenTTL': OAUTH(INT(60, 3600)),
  // One row for both (they go together); "no terms" is the removal of the row.
  'oauth.developerTerms': OAUTH({
    type: 'object',
    additionalProperties: false,
    required: ['url', 'version'],
    properties: {
      url: HTTPS_URL_VALUE,
      version: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[^\\s' + CONTROL + ']+$' }
    }
  }, { crossCheck: developerProblems }),
  // developer/config.ts MAX_LIMIT.
  'oauth.clientRegistration.limits.appsPerAccount': OAUTH(INT(1, 1000), { crossCheck: developerProblems }),
  'oauth.clientRegistration.limits.creationsPerDay': OAUTH(INT(1, 1000), { crossCheck: developerProblems }),
  'oauth.clientRegistration.audiences': OAUTH_GUARDED({ type: 'array', maxItems: 100, uniqueItems: true, items: HTTPS_URL_VALUE }, { crossCheck: developerProblems }),
  ...METADATA_KEYS
};

/**
 * The OpenID Connect signing keys: one sealed row for the whole platform
 * (every core publishes the same JWK Set and signs with the same first key,
 * whatever issuer a relying party is given), read at each use
 * (oauth2/src/signingKeys.ts), so `live`. Generated on a core and rotated by
 * the acts of `system.oauthSigningKeys.*` / `bin/platform-config.js
 * signing-keys` (platformConfig/signingKeysRow.ts), which enforce the waits;
 * never uploaded through the API (its generic PUT is refused, 409
 * `oauth-signing-keys-use-acts`; a key that exists already is stored from a
 * core's shell: `signing-keys adopt`, `set --secret`). The FIRST entry signs; the times are those
 * of the rotation (ms). The row replaces a core's file list; a core that keeps
 * its own pins the key. The first key turns OpenID Connect on on every core
 * that applies the row.
 *
 * The OAuth extension's options: opaque to the core (the extension's own
 * contract), so an open object with a bounded check of its shape; read once
 * when the OAuth routes mount (`early`, through the boot cache; a restart of
 * the workers). A core whose extension needs other options pins the key.
 */
const SIGNING_KEY_TIME = Object.freeze({ type: 'integer', minimum: 0, maximum: 8640000000000000 });
export const SIGNING_KEYS_MAX = 4;
const SIGNING_KEYS_VALUE = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: SIGNING_KEYS_MAX,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['kid', 'privateKeyPem', 'createdAt'],
    properties: {
      // oauth2/src/signingKeys.ts KID_RE.
      kid: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[!-~]{1,128}$' },
      privateKeyPem: { type: 'string', minLength: 1, maxLength: 8192 },
      createdAt: SIGNING_KEY_TIME,
      signingSince: SIGNING_KEY_TIME,
      signedUntil: SIGNING_KEY_TIME
    }
  }
});
function signingKeysValueProblem (value: unknown): string | null {
  const problems = signingKeysProblems(value);
  return problems.length === 0 ? null : problems.join('; ');
}
export const EXTENSION_OPTIONS_MAX_BYTES = 16 * 1024;
export const EXTENSION_OPTIONS_MAX_DEPTH = 8;
const FORBIDDEN_MEMBERS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** Plain JSON, at most 16 KiB serialised and 8 levels deep, no member named `__proto__`, `constructor` or `prototype`. Names the rule, never a member. */
export function extensionOptionsProblem (value: unknown): string | null {
  const walk = (v: unknown, depth: number): string | null => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? null : 'a number is not finite';
    if (depth > EXTENSION_OPTIONS_MAX_DEPTH) return 'nested more than ' + EXTENSION_OPTIONS_MAX_DEPTH + ' levels deep';
    if (Array.isArray(v)) {
      for (const item of v) {
        const p = walk(item, depth + 1);
        if (p != null) return p;
      }
      return null;
    }
    if (typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return 'not plain JSON (objects, arrays, strings, numbers, booleans, null)';
    for (const name of Object.keys(v as object)) {
      if (FORBIDDEN_MEMBERS.has(name)) return 'a member named __proto__, constructor or prototype';
      // The configuration's path separator: the merge of the scopes would split such a member into nested ones.
      if (name.includes(':')) return 'a member name holding ":"';
      const p = walk((v as Record<string, unknown>)[name], depth + 1);
      if (p != null) return p;
    }
    return null;
  };
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return 'the options of the OAuth extension: an object';
  const shape = walk(value, 1);
  if (shape != null) return 'the options of the OAuth extension: ' + shape;
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > EXTENSION_OPTIONS_MAX_BYTES) {
    return 'the options of the OAuth extension: at most ' + EXTENSION_OPTIONS_MAX_BYTES + ' bytes serialised';
  }
  return null;
}
const OAUTH_SECRET = { sensitive: true, ownerOnly: true, secret: true as const, replaces: true };
const OAUTH_SECRET_KEYS: Record<string, KeyDef> = {
  'oauth.signingKeys': OAUTH(SIGNING_KEYS_VALUE, { ...OAUTH_SECRET, valueCheck: signingKeysValueProblem }),
  'oauth.extensionOptions': OAUTH({ type: 'object' }, {
    ...OAUTH_SECRET, appliesAt: 'restart', early: true, localCheck: earlyLocalCheck, valueCheck: extensionOptionsProblem
  })
};

/**
 * Cross-account messaging (`cmc`): the peers whose identity is pinned
 * (`trustedPeers`) and the platforms exchanges are limited to
 * (`allowedPeerHosts`; "no restriction" is the removal of the row), read at
 * each call, owner-only with a recent second factor (they decide whose
 * identity is trusted and which platforms are reached). The budgets of a
 * group's member accesses, read at each call. The member accesses' lifetimes
 * and name-only fallback, read when the API methods are registered (after a
 * restart of the workers); `minTtl`, `maxTtl` and `allowNameOnly` with a
 * recent second factor, and `minTtl` may not exceed `maxTtl` (checked at a
 * write and at each load).
 *
 * Left in the files: `allowedPrivateHosts` (opens a core's private network,
 * as for webhooks), `retryLoop.*` (the retry loop's process scheduling),
 * `memberAccess.maxInFlightPerMembership` and `memberAccess.sweepIntervalMs`
 * (per worker, the loop worker's scheduling).
 */
async function cmcProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeCmcConfig } = await import('../outbound/peerFetch.ts');
  return describeCmcConfig(config.get('cmc'), config.get('cluster:allowInsecurePeerUrl') === true).problems.map((p) => p.message);
}

/**
 * The member access lifetimes: the shortest may not exceed the longest (the
 * reader would raise the longest to it, `handleMemberAccess.ts`).
 */
async function memberAccessTtlProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const min = config.get('cmc:memberAccess:minTtl');
  const max = config.get('cmc:memberAccess:maxTtl');
  return typeof min === 'number' && typeof max === 'number' && min > max
    ? [`cmc.memberAccess.minTtl (${min}) exceeds cmc.memberAccess.maxTtl (${max}): the longest lifetime of a member access would be raised to it`]
    : [];
}

const CMC = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, capability: 'config', ...extra });
const CMC_KEYS: Record<string, KeyDef> = {
  'cmc.trustedPeers': CMC({
    type: 'array',
    maxItems: 100,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'api'],
      properties: {
        host: { type: 'string', minLength: 1, maxLength: 260, pattern: '^[^\\s' + CONTROL + '/@]+$' },
        api: { type: 'string', maxLength: 2048, pattern: '^https?://' + URL_TAIL }
      }
    }
  }, { ...GUARDED, crossCheck: cmcProblems }),
  'cmc.allowedPeerHosts': CMC({ type: 'array', maxItems: 1000, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 260, pattern: '^[^\\s' + CONTROL + '/@]+$' } },
    { ...GUARDED, crossCheck: cmcProblems }),
  'cmc.memberAccess.ratePerMinute': CMC(INT(1, 100000)),
  'cmc.memberAccess.mintBurst': CMC(INT(1, 100000)),
  'cmc.memberAccess.askRatePerMinute': CMC(INT(1, 100000)),
  'cmc.memberAccess.askBurst': CMC(INT(1, 100000)),
  'cmc.memberAccess.chatRatePerMinute': CMC(INT(1, 100000)),
  'cmc.memberAccess.chatBurst': CMC(INT(1, 100000)),
  'cmc.memberAccess.defaultTtl': CMC(INT(60, 30 * DAY_MS / 1000), { appliesAt: 'restart' }),
  // The reader raises the longest lifetime to the shortest: a shortest above the longest would widen it.
  'cmc.memberAccess.minTtl': CMC(INT(1, DAY_MS / 1000), { appliesAt: 'restart', stepUp: true, crossCheck: memberAccessTtlProblems }),
  // How long a member access on a patient's account may live.
  'cmc.memberAccess.maxTtl': CMC(INT(60, 30 * DAY_MS / 1000), { appliesAt: 'restart', stepUp: true, crossCheck: memberAccessTtlProblems }),
  // A member access that names the member only (weaker attribution).
  'cmc.memberAccess.allowNameOnly': CMC(BOOL, { appliesAt: 'restart', stepUp: true })
};

/**
 * Account delegation: the pending-invite limits and the policy of the
 * accounts a delegation creates, read at each call (and checked again when
 * the workers start). `accountCreation.followRegistrationPolicy: false` lets
 * any account create accounts whatever the registration policy: owner-only
 * with a recent second factor; the daily creation limit: a recent second
 * factor. `delegation.active` stays in the files: it wires the guards of the
 * delegation namespace when the workers start (false opens it).
 */
async function delegationProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeDelegationLimits } = await import('api-server/src/methods/helpers/delegationInvites.ts');
  return describeDelegationLimits({ get: (key: string) => config.get(key), has: (key: string) => config.get(key) !== undefined }).problems;
}

const DELEGATION = (schema: Record<string, unknown>, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, capability: 'config', crossCheck: delegationProblems, ...extra });
const DELEGATION_KEYS: Record<string, KeyDef> = {
  // delegationInvites.ts MAX_INVITE_CAP.
  'delegation.maxPendingInvitesReceived': DELEGATION(INT(1, 500)),
  'delegation.maxPendingInvitesSent': DELEGATION(INT(1, 500)),
  'delegation.accountCreation.followRegistrationPolicy': DELEGATION(BOOL, GUARDED),
  'delegation.accountCreation.maxPerDay': DELEGATION(INT(1, 1000), { stepUp: true })
};

/**
 * Shared secrets (one-time hand-off of a secret), read at each call. Off,
 * the access-request hand-off gives the token in the answer instead and SSO
 * sign-ins fail: owner-only with a recent second factor, refused while SSO
 * is on. The longest lifetime: a recent second factor.
 */
async function sharedSecretsProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  return config.get('sso:enabled') === true && config.get('sharedSecrets:enabled') === false
    ? ['sharedSecrets.enabled false while sso.enabled is true on this core: the SSO callback hands the session token through a shared secret only']
    : [];
}
const SHARED_SECRETS_KEYS: Record<string, KeyDef> = {
  'sharedSecrets.enabled': DATA(BOOL, { ...GUARDED, crossCheck: sharedSecretsProblems }),
  'sharedSecrets.maxSizeBytes': DATA(INT(256, 65536)),
  'sharedSecrets.maxTtl': DATA(INT(60, 365 * 24 * 3600), { stepUp: true })
};

/**
 * The platform's setup (before its first administrator): the lifetime of a
 * setup code and whether accounts may register while the setup is pending,
 * read at use (`setup.registrationWhilePending` at each registration, the
 * lifetime when a code is issued). Owner-only with a recent second factor:
 * they decide who may claim the platform. The administration configuration
 * check runs at write and at load (a row it refuses would shut
 * administration on a core).
 */
const SETUP_KEYS: Record<string, KeyDef> = {
  // admin/config.ts LIMITS.codeTtlHours.
  'setup.codeTtlHours': DATA(INT(1, 720), { ...GUARDED, crossCheck: adminConfigProblems }),
  'setup.registrationWhilePending': DATA({ enum: ['closed', 'open'] }, { ...GUARDED, crossCheck: adminConfigProblems })
};

/**
 * Sign-in policy: the password rules, the failed-password limits, the
 * lifetimes of sessions and password-reset requests, the trusted
 * applications, the administrator sessions and the second-factor policy.
 * Read at use (the session and reset lifetimes by the storages at each
 * session and request, in every worker that authenticates a personal
 * token): a change applies at once. Owner-only with a recent second factor,
 * shown in clear.
 *
 * Each key but `auth.trustedApps` has a floor order (`KeyDef.floor`): a row
 * applies on a core unless that core's operator set a stricter value, which
 * it keeps (the row is listed as not applied there, reason `floor`); an
 * operator value is compared as the readers read it (`floorRead`,
 * `operatorValue`), and one that still has no place in the order keeps every
 * row out on that core. The defaults the release ships are no minimum.
 *
 * The floor is per key: a core that tunes one key of a limiter block
 * (`auth.passwordAttempts`, `services.mfa.attempts`) writes every key of the
 * block in its files. A row of a limiter key is never laxer than the default
 * the release ships (`SHIPPED_POLICY_DEFAULTS`: the schema's bound on the lax
 * side), so no combination of rows weakens a limiter below the defaults; the
 * files may still say less (a core that throttles at the edge pins the key).
 * A row cannot turn the second factor off either: those four switches accept
 * their strict value only, turning one off stays a line in each core's files
 * (and the removal of the row).
 *
 * `auth.trustedApps` replaces the files' list on every core, whole; a core
 * that keeps its own list pins the key (`platform.configStore.localOnly`).
 * Its line stays in the files (the boot requires it). An entry trusting
 * every origin (`<app>@*`), or every host under a top-level domain, a public
 * second level or a shared hosting suffix (`*.com`, `*.co.uk`, `*.github.io`),
 * is refused in a row.
 *
 * Lockout guards (`system.platformConfig.set` / `delete` / `seed`): a
 * trusted-apps value that would no longer trust the portal calling, and a
 * write of an `adminMfa` key by a session that did not pass a second factor
 * (but `services.mfa.active` turned on through the session's home core where
 * the second factor is off).
 * They keep an administrator from locking themselves out; they are no
 * barrier against an owner session in other hands (a client chooses its
 * headers): the owner permission, the step-up, the audit and the history are.
 */
async function passwordAgeProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const min = config.get('auth:passwordAgeMinDays');
  const max = config.get('auth:passwordAgeMaxDays');
  const problems: string[] = [];
  if (typeof min === 'number' && typeof max === 'number' && max > 0 && min >= max) {
    problems.push(`auth.passwordAgeMinDays (${min}) is not below auth.passwordAgeMaxDays (${max}): a password would expire before it may be changed`);
  }
  if (typeof max === 'number' && max > 0) {
    const { isMailKindSwitchedOnInConfig, isMissingOrSentinel } = await import('../emails/mailCapability.ts');
    if (!isMailKindSwitchedOnInConfig(config, 'resetPassword') || isMissingOrSentinel(config.get('auth:passwordResetPageURL'))) {
      problems.push('auth.passwordAgeMaxDays expires passwords while the password-reset mail (and its page) is not on for this core: an expired password could not be replaced');
    }
  }
  return problems;
}

/** Every entry of `auth.trustedApps` parses, and it holds one at least. */
async function trustedAppsProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { parseTrustedApps } = await import('../auth/trustedApps.ts');
  const { apps, errors } = parseTrustedApps(config.get('auth:trustedApps'));
  const problems = errors.map((e) => 'auth.trustedApps entry is invalid: ' + e);
  if (errors.length === 0 && apps.length === 0) problems.push('auth.trustedApps holds no entry: no application could sign in from a browser');
  return problems;
}

/** The problems of `services.mfa` (the boot check), its module loaded at use. */
async function mfaProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeMfaConfig } = await import('../mfa/configCheck.ts');
  return describeMfaConfig(config.get('services:mfa')).problems.map((p) => p.message);
}

const POLICY = (schema: Record<string, unknown>, floor: FloorOrder | null, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt: 'live', sensitive: false, stepUp: true, ownerOnly: true, capability: 'config', ...(floor != null ? { floor } : {}), ...extra });
const HIGHER: FloorOrder = Object.freeze({ stricter: 'higher' });
const LOWER: FloorOrder = Object.freeze({ stricter: 'lower' });
const LOWER_ZERO_OFF: FloorOrder = Object.freeze({ stricter: 'lower', zeroIsOff: true });
const ONLY = (value: boolean) => Object.freeze({ enum: [value] });
// No control character; an entry whose origin pattern is `*` (any origin, none included) is refused.
const TRUSTED_APPS_VALUE = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 20000,
  pattern: '^(?!(?:[^,]*,)*\\s*[^,\\s]+\\s*@\\s*\\*\\s*(?:,|$))[^\\u0000-\\u001f\\u007f]*$'
});

/**
 * Second-level labels under which a registry sells names (`co.uk`, `com.au`,
 * ...): a wildcard over one of them trusts every site of a country. Not a
 * public-suffix list: a heuristic for the obvious cases, the files may
 * still say anything.
 */
const PUBLIC_SECOND_LEVELS = new Set(['ac', 'ad', 'asso', 'biz', 'co', 'com', 'ed', 'edu', 'firm', 'gen', 'go', 'gob', 'gouv', 'gov', 'gr',
  'gv', 'ind', 'info', 'int', 'lg', 'ltd', 'me', 'mil', 'ne', 'net', 'nhs', 'nom', 'or', 'org', 'plc', 'police', 'sch', 'tm']);

/**
 * An entry of `auth.trustedApps` whose host pattern trusts every host under a
 * top-level domain, a public second level or a shared hosting suffix (`*.com`,
 * `*.co.uk`, `*.localhost`, `*.github.io`): near any origin, refused in a row
 * like `<app>@*`. The hosting suffixes (where anyone gets a host of their
 * own) are the well-known ones the mail templates' link hosts refuse too.
 */
export function nearAnyOriginProblem (value: unknown): string | null {
  for (const app of parseTrustedApps(value).apps) {
    if (app.origin.any || !app.origin.subdomainsOf) continue;
    const labels = app.origin.host.toLowerCase().split('.').filter((l) => l !== '');
    if (labels.length < 2 || (labels.length === 2 && PUBLIC_SECOND_LEVELS.has(labels[0])) || HOSTING_DOMAINS.has(labels.join('.'))) {
      return `the entry of ${app.appId} trusts every host under "${app.origin.host}": name a domain of your own (a row may not trust near any origin; a core's files may, with the key pinned)`;
    }
  }
  return null;
}

/** A limiter key: a row never laxer than the default the release ships (the lax end of its bounds). */
const LIMIT = (key: string, order: FloorOrder, laxest: number, strictest: number, zeroIsDefault = false): KeyDef => {
  const shipped = SHIPPED_POLICY_DEFAULTS[key];
  const bounds = order.stricter === 'higher' ? INT(Math.max(laxest, shipped), strictest) : INT(strictest, Math.min(laxest, shipped));
  return POLICY(bounds, order, { floorRead: countRead(shipped, zeroIsDefault) });
};

const SIGN_IN_POLICY_KEYS: Record<string, KeyDef> = {
  // At most what the API accepts as a password (100 characters) and under bcrypt's 72 bytes.
  'auth.passwordComplexityMinLength': POLICY(INT(0, 64), HIGHER),
  // Four character categories (users/passwordRules.ts).
  'auth.passwordComplexityMinCharCategories': POLICY(INT(0, 4), HIGHER),
  // The storages keep every former password hash.
  'auth.passwordPreventReuseHistoryLength': POLICY(INT(0, 50), HIGHER),
  'auth.passwordAgeMinDays': POLICY(INT(0, 365), HIGHER, { crossCheck: passwordAgeProblems }),
  // 0: no expiry; else 30 days at least, so a row cannot expire every password of the platform the same day.
  'auth.passwordAgeMaxDays': POLICY({ type: 'integer', minimum: 0, maximum: 3650, not: { minimum: 1, maximum: 29 } }, LOWER_ZERO_OFF, { crossCheck: passwordAgeProblems }),
  // The limiters: from the shipped default (5 free failures, 2 s, 300 s, 900 s windows, 30 per address) to the strict end.
  'auth.passwordAttempts.freeFailures': LIMIT('auth.passwordAttempts.freeFailures', LOWER, 100, 0),
  'auth.passwordAttempts.baseSeconds': LIMIT('auth.passwordAttempts.baseSeconds', HIGHER, 1, 300),
  'auth.passwordAttempts.maxSeconds': LIMIT('auth.passwordAttempts.maxSeconds', HIGHER, 1, 86400),
  'auth.passwordAttempts.windowSeconds': LIMIT('auth.passwordAttempts.windowSeconds', HIGHER, 60, 86400),
  // 3 at least (every user behind one proxy address shares the budget).
  'auth.passwordAttempts.perIp.maxFailures': LIMIT('auth.passwordAttempts.perIp.maxFailures', LOWER_ZERO_OFF, 100000, 3),
  'auth.passwordAttempts.perIp.windowSeconds': LIMIT('auth.passwordAttempts.perIp.windowSeconds', HIGHER, 60, 86400, true),
  // Milliseconds: 5 minutes to 365 days. A value the engines do not read (0, text) is their default.
  'auth.sessionMaxAge': POLICY(INT(5 * 60000, 365 * DAY_MS), LOWER, { floorRead: lifetimeRead(SHIPPED_POLICY_DEFAULTS['auth.sessionMaxAge']) }),
  // Milliseconds: 5 minutes to 7 days.
  'auth.passwordResetRequestMaxAge': POLICY(INT(5 * 60000, 7 * DAY_MS), LOWER, { floorRead: lifetimeRead(SHIPPED_POLICY_DEFAULTS['auth.passwordResetRequestMaxAge']) }),
  'auth.trustedApps': POLICY(TRUSTED_APPS_VALUE, null, { crossCheck: trustedAppsProblems, valueCheck: nearAnyOriginProblem }),
  // admin/config.ts LIMITS (the files accept 1 minute).
  'admin.session.ttlMinutes': POLICY(INT(5, 24 * 60), LOWER, { crossCheck: adminConfigProblems, floorRead: minutesRead(SHIPPED_POLICY_DEFAULTS['admin.session.ttlMinutes']) }),
  'admin.session.stepUpMinutes': POLICY(INT(1, 60), LOWER, { crossCheck: adminConfigProblems, floorRead: minutesRead(SHIPPED_POLICY_DEFAULTS['admin.session.stepUpMinutes']) }),
  'admin.session.requireMfa': POLICY(ONLY(true), { stricter: true }, { crossCheck: adminConfigProblems, adminMfa: true }),
  'services.mfa.active': POLICY(ONLY(true), { stricter: true }, { crossCheck: mfaProblems, adminMfa: true }),
  'services.mfa.methods.totp.active': POLICY(ONLY(true), { stricter: true }, { crossCheck: mfaProblems }),
  'services.mfa.allowLoginWhenMethodInactive': POLICY(ONLY(false), { stricter: false }, { crossCheck: mfaProblems }),
  'services.mfa.attempts.perSession': LIMIT('services.mfa.attempts.perSession', LOWER, 100, 1),
  'services.mfa.attempts.perAccountWindowSeconds': LIMIT('services.mfa.attempts.perAccountWindowSeconds', HIGHER, 60, 86400),
  'services.mfa.attempts.backoff.freeFailures': LIMIT('services.mfa.attempts.backoff.freeFailures', LOWER, 100, 0),
  'services.mfa.attempts.backoff.baseSeconds': LIMIT('services.mfa.attempts.backoff.baseSeconds', HIGHER, 1, 300),
  'services.mfa.attempts.backoff.maxSeconds': LIMIT('services.mfa.attempts.backoff.maxSeconds', HIGHER, 1, 86400)
};

/**
 * The second factor by SMS: the method's switch and settings, its send
 * limits and the provider's endpoints. Read at each use (the SMS method of a
 * process is built again when its settings change, mfa/index.ts): a change
 * applies at once. Owner-only with a recent second factor, the boot check of
 * `services.mfa` at write and at load.
 *
 * Floor orders (`KeyDef.floor`): a send limit lower is stricter, but the
 * interval between two sends (higher); 0 (off) stays a line of the files,
 * never a row. A code longer, and a shorter code lifetime, are stricter. The
 * switch, the mode, the default method and the enrolment keys have no order:
 * the row replaces the files' value, a core that keeps its own pins the key.
 *
 * `services.mfa.methods.sms.endpoints` (URLs, request templates and headers,
 * which carry the provider's credentials) is a secret: sealed under the key
 * root, a region with its own provider writes a row of its cores (sealed
 * under each one's `core.secretsKey`). It replaces the files' endpoints whole.
 * The legacy `services.mfa.sms.*` and `services.mfa.mode` stay in the files.
 */
const SMS_HEADER_NAME = '^[A-Za-z0-9!#$%&\'*+.^_`|~-]{1,100}$';
// A header value: no control character but the tab (a CR or LF would end the header line).
const SMS_HEADER_VALUE = '^[^\\u0000-\\u0008\\u000a-\\u001f\\u007f]*$';
const SMS_ENDPOINT = (withSuccess: boolean): Record<string, unknown> => ({
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^https?://[^\\s]+$' },
    method: { enum: ['POST', 'GET'] },
    body: { type: 'string', maxLength: 16384 },
    headers: { type: 'object', maxProperties: 30, additionalProperties: false, patternProperties: { [SMS_HEADER_NAME]: { type: 'string', maxLength: 4096, pattern: SMS_HEADER_VALUE } } },
    ...(withSuccess
      ? {
          success: {
            type: 'object',
            additionalProperties: false,
            required: ['jsonPath', 'equals'],
            properties: { jsonPath: { type: 'string', minLength: 1, maxLength: 200 }, equals: { type: ['string', 'number', 'boolean'], maxLength: 1000 } }
          }
        }
      : {})
  }
});
const SMS_ENDPOINTS_VALUE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: { challenge: SMS_ENDPOINT(false), verify: SMS_ENDPOINT(true), single: SMS_ENDPOINT(false) }
});
const SMS_CONTENT_KEYS_VALUE = Object.freeze({
  type: 'array',
  maxItems: 20,
  uniqueItems: true,
  items: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z][A-Za-z0-9_-]*$', not: { enum: ['phone', 'method', 'password', 'code'] } }
});

const SMS_KEYS: Record<string, KeyDef> = {
  'services.mfa.defaultMethod': POLICY({ enum: ['totp', 'sms'] }, null, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.active': POLICY(BOOL, null, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.mode': POLICY({ enum: ['single', 'challenge-verify'] }, null, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.contentKeys': POLICY(SMS_CONTENT_KEYS_VALUE, null, { crossCheck: mfaProblems }),
  // From the shipped 6 digits up; from the shipped 300 s down.
  'services.mfa.methods.sms.codeLength': POLICY(INT(6, 10), HIGHER, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.codeTtlSeconds': POLICY(INT(30, 3600), LOWER, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.sendLimits.minIntervalSeconds': POLICY(INT(1, 3600), HIGHER, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.sendLimits.perUserPerHour': POLICY(INT(1, 1000), LOWER_ZERO_OFF, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.sendLimits.perCorePerHour': POLICY(INT(1, 1000000), LOWER_ZERO_OFF, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.sendLimits.perDestinationPerDay': POLICY(INT(1, 1000), LOWER_ZERO_OFF, { crossCheck: mfaProblems }),
  'services.mfa.methods.sms.endpoints': POLICY(SMS_ENDPOINTS_VALUE, null, {
    sensitive: true, secret: true, perCore: true, replaces: true, crossCheck: mfaProblems, valueCheck: smsEndpointsProblem
  })
};

/**
 * The hostings hierarchy (regions > zones > hostings): what `/reg/hostings`
 * lists and what the `region:`, `zone:` and `hosting:` scopes of the
 * administrator grants and an OAuth client's regions are matched against.
 * One row for the whole hierarchy, read at use, that replaces the files'
 * value whole (`replaces`: a region the row leaves out is gone); "no
 * hierarchy" is the removal of the row (each core reads its files again).
 * Owner-only with a recent second factor: it decides what each scoped
 * administrator grant covers. A write that would leave a core's hosting or an
 * active grant's scope out of the hierarchy is refused by the API
 * (`platform-config-in-use`).
 *
 * A key (region, zone, hosting) follows the stricter of the grant scope id and
 * the OAuth region key, so every key can be named by both; zone keys are
 * unique across regions and hosting keys across the hierarchy
 * (`describeHostings`, the boot check). `available` and `availableCore` of a
 * hosting are accepted and ignored (`/reg/hostings` computes them from the
 * cores at each read; the install wizard's example writes them).
 */
const HOSTING_KEY = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
/** Most regions an OAuth client may name (oauth2 clientRegistry.ts MAX_REGIONS), and zones and hostings by node. */
const HOSTINGS_MAX_CHILDREN = 32;
const HOSTING_LABEL = Object.freeze({ type: 'string', minLength: 1, maxLength: 200, pattern: '^[^' + CONTROL + ']+$' });
const HOSTING_LOCALIZED = Object.freeze({
  type: 'object',
  maxProperties: 20,
  additionalProperties: false,
  patternProperties: { '^[a-z]{2}(-[A-Za-z]{2,4})?$': HOSTING_LABEL }
});
const childrenOf = (node: Record<string, unknown>, min: number): Record<string, unknown> => ({
  type: 'object',
  minProperties: min,
  maxProperties: HOSTINGS_MAX_CHILDREN,
  additionalProperties: false,
  patternProperties: { [HOSTING_KEY]: node }
});
const HOSTING_NODE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    name: HOSTING_LABEL,
    description: HOSTING_LABEL,
    localizedDescription: HOSTING_LOCALIZED,
    url: URL_VALUE,
    available: { type: 'boolean' },
    availableCore: { type: 'string', maxLength: 2048 }
  }
});
const ZONE_NODE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['hostings'],
  properties: { name: HOSTING_LABEL, localizedName: HOSTING_LOCALIZED, hostings: childrenOf(HOSTING_NODE, 0) }
});
const REGION_NODE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['zones'],
  properties: { name: HOSTING_LABEL, localizedName: HOSTING_LOCALIZED, zones: childrenOf(ZONE_NODE, 0) }
});
export const HOSTINGS_VALUE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['regions'],
  properties: { regions: childrenOf(REGION_NODE, 1) }
});

/** The first problem of the hierarchy the boot check would report (a zone or hosting key listed twice), or null. */
export function hostingsValueProblem (value: unknown): string | null {
  const problems = describeHostings({ get: (key: string) => (key === 'hostings' ? value : undefined) });
  return problems.length > 0 ? problems[0].message : null;
}

const HOSTINGS_KEYS: Record<string, KeyDef> = {
  hostings: {
    schema: HOSTINGS_VALUE,
    appliesAt: 'live',
    sensitive: false,
    stepUp: true,
    ownerOnly: true,
    capability: 'config',
    replaces: true,
    valueCheck: hostingsValueProblem
  }
};

/**
 * Keys read before the platform store answers (`early`): when the storages
 * start (each process), they apply through the boot cache, at the next start
 * of the processes that read them.
 *
 * - `integrity.isActive.*`: captured when the integrity module loads. The
 *   strict value only: a row turns a check on, turning one off stays a file
 *   line. `accesses` is also written by the master (its jobs): a restart of
 *   the service.
 *
 * Every early key has the local check `earlyLocalCheck`: a core without a
 * boot cache (`platform.configStore.cacheFile: false`) cannot apply such a
 * row, which is then listed as not applied there. A secret may be early only
 * with this check (it takes no value, its message quotes none), on a key that
 * applies at a restart.
 */
export function earlyLocalCheck (config: LocalReader): string | null {
  return cacheFilePath(config) == null
    ? 'this core has no boot cache (platform.configStore.cacheFile: false, or no data directory): a key read before the platform store answers cannot take a row here'
    : null;
}

const EARLY_KEYS: Record<string, KeyDef> = {
  'integrity.isActive.events': { schema: ONLY(true), appliesAt: 'restart', sensitive: false, ...GUARDED, capability: 'config', early: true, localCheck: earlyLocalCheck },
  'integrity.isActive.attachments': { schema: ONLY(true), appliesAt: 'restart', sensitive: false, ...GUARDED, capability: 'config', early: true, localCheck: earlyLocalCheck },
  'integrity.isActive.accesses': { schema: ONLY(true), appliesAt: 'host-restart', sensitive: false, ...GUARDED, capability: 'config', early: true, localCheck: earlyLocalCheck }
};

/**
 * The limits of one account and of the fields it stores (`limits.account`,
 * `limits.fields`, `limits.accesses`, `limits.events`), read at each call by
 * the API workers (methods/helpers/accountLimits.ts). A row of a field limit
 * cannot turn it off (0 stays a file line) and keeps a size an ordinary write
 * still fits in; an account quota may be 0 (off, the shipped default). A quota
 * of events or attachment bytes applies only on a core whose data store
 * counts them (`quotaStoreProblem`, the master's boot check).
 */
const QUOTA_COUNTED: Readonly<Record<string, keyof AccountLimits>> = Object.freeze({
  'limits.account.maxEvents': 'maxEvents',
  'limits.account.maxAttachmentBytes': 'maxAttachmentBytes'
});
function quotaLocalCheck (key: string) {
  return (config: LocalReader, value: unknown): string | null => {
    const name = QUOTA_COUNTED[key];
    if (name == null || value === 0) return null;
    const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
    const custom = read('custom:dataStores');
    if (Array.isArray(custom) && custom.some((d) => d != null && (d as { id?: unknown }).id === 'local' && (d as { override?: unknown }).override === true)) {
      return 'this core runs a data store of its own (custom.dataStores): set the quota in its files, where its boot checks the store';
    }
    const store = dataStoreProbe?.() as Record<string, unknown> | null | undefined;
    if (store == null) return DATA_STORE_NOT_STARTED;
    const missing = LOCAL_USAGE_METHODS.filter((m) => typeof store[m] !== 'function');
    return unenforceableQuotas({ ...ACCOUNT_LIMIT_DEFAULTS, maxEvents: 0, maxAttachmentBytes: 0, [name]: value as number }, missing);
  };
}
const LIMIT_ROW = (key: string, minimum: number, maximum: number): KeyDef =>
  ({ schema: INT(minimum, maximum), appliesAt: 'live', sensitive: false, stepUp: true, capability: 'config', localCheck: quotaLocalCheck(key) });
const ACCOUNT_LIMIT_ROWS: Record<string, KeyDef> = {
  'limits.account.maxEvents': LIMIT_ROW('limits.account.maxEvents', 0, 1000000000),
  'limits.account.maxAttachmentBytes': LIMIT_ROW('limits.account.maxAttachmentBytes', 0, 1000000000000000),
  'limits.account.maxAccesses': LIMIT_ROW('limits.account.maxAccesses', 0, 10000000),
  'limits.fields.maxClientDataBytes': LIMIT_ROW('limits.fields.maxClientDataBytes', 1024, 100000000),
  'limits.fields.maxDescriptionBytes': LIMIT_ROW('limits.fields.maxDescriptionBytes', 256, 100000000),
  'limits.accesses.maxPermissions': LIMIT_ROW('limits.accesses.maxPermissions', 10, 100000),
  'limits.events.maxAttachments': LIMIT_ROW('limits.events.maxAttachments', 1, 10000),
  'limits.events.maxContentBytes': LIMIT_ROW('limits.events.maxContentBytes', 1024, 10000000000)
};

/**
 * The hosted sites and the adapter routes (platformConfig/siteRows.ts): one
 * object row each, merged with the files' value by name (a core keeps the
 * sites and the routes of its files; a sites row only adds sites, a core
 * whose files define one of its names does not apply it). The API workers mount both
 * when they start (a restart of the workers); the master checks them at its
 * start, and republishes the site names on this core's core-info row after
 * each load (the embedded DNS answers a site name with the cores that list
 * it, every core reserves it as a username). Owner-only with a recent second
 * factor: a site serves pages under the platform's name (in dnsLess, on the
 * API's own origin), a route sends a path of every host to a sidecar. A site
 * name held by an account or a name of the platform is refused at write (409
 * `hosted-site-name-in-use`); a row site that fails a core's boot checks is
 * not served on that core nor advertised by it, it never stops a boot.
 */
const SITE_KEYS: Record<string, KeyDef> = {
  hostedSites: {
    schema: HOSTED_SITES_VALUE,
    appliesAt: 'restart',
    sensitive: false,
    ...GUARDED,
    capability: 'config',
    valueCheck: hostedSitesRowProblem,
    crossCheck: hostedSitesRowProblems
  },
  adapterRoutes: {
    schema: ADAPTER_ROUTES_VALUE,
    appliesAt: 'restart',
    sensitive: false,
    ...GUARDED,
    capability: 'config',
    valueCheck: adapterRoutesRowProblem,
    localCheck: adapterRoutesLocalCheck,
    crossCheck: adapterRoutesRowProblems
  }
};

export const SCHEMA: SchemaMap = Object.freeze({
  ...EARLY_KEYS,
  ...SITE_KEYS,
  ...ACCOUNT_LIMIT_ROWS,
  ...SERVICE_KEYS,
  ...SIGN_IN_KEYS,
  ...OAUTH_KEYS,
  ...PORTAL_KEYS,
  ...MANAGED_STORAGE_KEYS,
  ...DATA_POLICY_KEYS,
  ...MAIL_KEYS,
  ...LETS_ENCRYPT_KEYS,
  ...OAUTH_REMAINDER_KEYS,
  ...OAUTH_SECRET_KEYS,
  ...CMC_KEYS,
  ...DELEGATION_KEYS,
  ...SHARED_SECRETS_KEYS,
  ...SETUP_KEYS,
  ...SIGN_IN_POLICY_KEYS,
  ...SMS_KEYS,
  ...HOSTINGS_KEYS
});

/**
 * The per-core keys: a value of one core, held in the platform store as a
 * row of that core (`core-config/<coreId>/<key>`), written through that core
 * only. A key here has no platform row (a `platform-config/<key>` row of it is
 * skipped at load and refused at write). Their capability is `coreConfig`.
 * The platform keys that also accept a row of a core are marked `perCore`
 * in `SCHEMA`.
 *
 * When a change applies (`appliesAt`) follows each key's readers: `live`
 * where the value is read at each use, `restart` where an API or HFS worker
 * captures it at its start, `host-restart` where the master captures it (its
 * jobs, the DNS server, the number of workers) or the previews worker (not
 * replaced by a restart of the workers). `core.hosting` places the core in
 * the hostings hierarchy (which `hosting:`, `zone:` and `region:` grants
 * cover it): `platformScope`, and a hosting of the hierarchy only (the API's
 * guard). Left in the files (with their reason): the audit filters, the
 * PostgreSQL pool and timeouts, `sso.stateKey` (a per-core state key), the other
 * `services.email.*` transport keys, the other `logs.*` keys (where to write, first
 * diagnostics), `eventFiles.previewsCacheMaxAge` (read by a clean-up process
 * that never loads the store), `oauth.audienceBoundSessions: false`. The two
 * log levels are read when the logger is set up, before any row: `early`,
 * through the boot cache.
 */
const CORE = (schema: Record<string, unknown>, appliesAt: AppliesAt, extra: Partial<KeyDef> = {}): KeyDef =>
  ({ schema, appliesAt, sensitive: false, capability: 'coreConfig', ...extra });
const STEP_UP = Object.freeze({ stepUp: true });

/**
 * The retention of the access deletion records on this core: the master's
 * purge removes a record for good (an audit page then names the removed
 * access by its id only), so a row applies, and is written, only when it
 * keeps the records at least as long as this core's own value (its files,
 * else 0); 0 keeps them forever, the longest. With the shipped 0, a row can
 * only hold 0. Reads this core's own value.
 */
function deletionRecordsRetentionCheck (config: LocalReader, value: unknown): string | null {
  return keptAtLeastLocally(config, 'accesses:deletionRecords:retentionDays', 'the access deletion records', value);
}

/**
 * The retention of the event deletion records: a row applies on a core, and
 * is written through it, only when it keeps them at least as long as this
 * core's own value (its files, else 0, forever). A row may lengthen the
 * retention or turn the purge off (0); turning it on or shortening it is a
 * line of the core's files.
 */
function eventDeletionRecordsRetentionCheck (config: LocalReader, value: unknown): string | null {
  return keptAtLeastLocally(config, 'versioning:deletionRecords:retentionDays', 'the event deletion records', value);
}

/** Why a retention row (`value` days, 0 forever) keeps less long than this core's own value at `path`, or null. */
function keptAtLeastLocally (config: LocalReader, path: string, what: string, value: unknown): string | null {
  const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
  const raw = read(path);
  const local = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (value === 0 || typeof value !== 'number') return null;
  if (local === 0) return `this core keeps ${what} forever (its own files): a row may only keep them forever (0)`;
  return value < local ? `this core keeps ${what} ${local} days (its own files): a row may only keep them at least as long` : null;
}

/** `http.trustedProxies` as the boot checks it (middleware/src/clientIp.ts): an entry that cannot be used, or a list trusting every client. */
function trustedProxiesProblem (value: unknown): string | null {
  return checkTrustedProxiesConfig(value, 0).problems[0]?.message ?? null;
}

/**
 * The log levels of the logger (boiler logging.ts). The schema takes every
 * level the files take, so that `logLevelFloorProblem` can say why a row
 * refuses one; the levels a row may hold are `ROW_LOG_LEVELS`.
 */
const logLevel = (): Record<string, unknown> => ({ type: 'string', enum: ['error', 'warn', 'info', 'debug'] });
/** The log levels a row may hold: none that hides warnings. */
const ROW_LOG_LEVELS: readonly string[] = Object.freeze(['warn', 'info', 'debug']);

/** A row of a log level never hides warnings: `error` stays a line of the configuration files. */
function logLevelFloorProblem (value: unknown): string | null {
  if (typeof value === 'string' && ROW_LOG_LEVELS.includes(value)) return null;
  return `a row may not hide warnings (it holds one of ${ROW_LOG_LEVELS.join(', ')}); set ${JSON.stringify(value)} in the configuration files`;
}

/** The problems of the mail transport (the boot check), its module loaded at use. */
async function mailTransportProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeMailCapability } = await import('../emails/mailCapability.ts');
  return describeMailCapability(config).problems;
}

/**
 * A URL a stored credential is sent to: https, or http to this host only (a
 * service beside the core), without credentials in it (`where`: where they
 * go instead). No message quotes the value.
 */
function credentialUrlProblem (value: unknown, where: string): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'not an absolute URL';
  }
  if (url.username !== '' || url.password !== '') return `a URL without credentials (${where})`;
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  return 'https, or http to this host only (localhost)';
}

/** `services.email.url`: https, or http to this host only (a mail service beside the core). */
function mailUrlProblem (value: unknown): string | null {
  return credentialUrlProblem(value, 'the key is services.email.key');
}

/**
 * `services.mfa.methods.sms.endpoints` in a row: each endpoint's URL https,
 * or http to this host only (its headers carry the provider's credential, its
 * URL may carry the phone number and the code). The files keep their freedom.
 */
function smsEndpointsProblem (value: unknown): string | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const [name, endpoint] of Object.entries(value as Record<string, unknown>)) {
    const url = (endpoint as { url?: unknown } | null)?.url;
    const problem = credentialUrlProblem(url, 'credentials go in the headers');
    if (problem != null) return `the URL of the ${name} endpoint: ${problem}`;
  }
  return null;
}

/**
 * The mail transport of this core: where its mails go and the credential of
 * that destination. Read at each send (the in-process mail component is
 * started again when its SMTP settings change, api-server mailing.ts): live.
 * The destination keys (host, port, TLS, the mail service's URL) decide where
 * the stored credential is sent: owner-only with a recent second factor, even
 * with no credential row. The credentials are secrets bound to them
 * (`KeyDef.secret`): the SMTP user and password are written as one object.
 * Left in the files: the method, the merge language, the default language,
 * the templates' folder.
 */
const MAIL_DEST = { stepUp: true, ownerOnly: true, crossCheck: mailTransportProblems };
const MAIL_SECRET = { sensitive: true, stepUp: true, ownerOnly: true, replaces: true, crossCheck: mailTransportProblems };
const SMTP_HOST_VALUE = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 255,
  pattern: '^([A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\\[[0-9A-Fa-f:.]{2,45}\\])$'
});
const MAIL_KEYS_OF_CORE: Record<string, KeyDef> = {
  'services.email.smtp.host': CORE(SMTP_HOST_VALUE, 'live', MAIL_DEST),
  'services.email.smtp.port': CORE(INT(1, 65535), 'live', MAIL_DEST),
  'services.email.smtp.secure': CORE(BOOL, 'live', MAIL_DEST),
  'services.email.smtp.auth': CORE({
    type: 'object',
    additionalProperties: false,
    required: ['user', 'pass'],
    properties: { user: { type: 'string', minLength: 1, maxLength: 320 }, pass: { type: 'string', minLength: 1, maxLength: 1024 } }
  // Bound to the TLS switch too: with the port left to its default, `secure`
  // decides whether the session is encrypted from its first byte.
  }, 'live', { ...MAIL_SECRET, secret: { boundTo: ['services.email.smtp.host', 'services.email.smtp.port', 'services.email.smtp.secure'] } }),
  'services.email.url': CORE({ type: 'string', minLength: 1, maxLength: 2048 }, 'live', { ...MAIL_DEST, valueCheck: mailUrlProblem }),
  'services.email.key': CORE({ type: 'string', minLength: 1, maxLength: 1024 }, 'live', { ...MAIL_SECRET, secret: { boundTo: ['services.email.url'] } })
};

/** The problems of the third-party sign-in configuration (the boot's check), its module loaded at use. */
async function ssoProblems (config: { get: (key: string) => unknown }): Promise<string[]> {
  const { describeSsoConfig } = await import('sso/src/configCheck.ts');
  return describeSsoConfig(config);
}

/**
 * Third-party sign-in of this core (Pryv as an OpenID Connect relying
 * party): kept per core (the callback is registered per core at each
 * provider). Read when the API workers mount their routes (components/sso
 * routes.ts, api-server routes/sso.ts), before the store answers: `early`,
 * through the boot cache, at the next start of the workers. Owner-only with a
 * recent second factor. The providers are one sealed secret (`issuer`,
 * `clientId`, `clientSecret`, `label` of each): a client secret is bound to its
 * issuer by construction. `ssoProblems` runs the boot's check on the
 * candidate: a row cannot turn sign-in on where the boot would refuse it (a
 * core with the embedded DNS, shared secrets off, no `sso.stateKey` in its
 * files, providers without a landing page). `sso.stateKey` stays a line of
 * each core's files.
 */
const SSO_PROVIDER_ID = '^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$';
const SSO_URL_OR_NONE = Object.freeze({ type: 'string', maxLength: 2048, pattern: '^$|^https://' + URL_TAIL });
const SSO_PROVIDERS_VALUE = Object.freeze({
  type: 'object',
  maxProperties: 10,
  additionalProperties: false,
  patternProperties: {
    [SSO_PROVIDER_ID]: {
      type: 'object',
      additionalProperties: false,
      required: ['issuer', 'clientId', 'clientSecret'],
      properties: {
        issuer: HTTPS_URL_VALUE,
        clientId: { type: 'string', minLength: 1, maxLength: 256 },
        clientSecret: { type: 'string', minLength: 1, maxLength: 1024 },
        label: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001f\\u007f]*$' }
      }
    }
  }
});
const SSO_KEY = { stepUp: true, ownerOnly: true, early: true, localCheck: earlyLocalCheck, crossCheck: ssoProblems };
/** `sso.landingPageURL`: no fragment (the callback appends its result as one). */
function landingPageProblem (value: unknown): string | null {
  return typeof value === 'string' && value.includes('#') ? 'a URL without a fragment ("#..."): the sign-in callback appends its result as one' : null;
}
const SSO_KEYS_OF_CORE: Record<string, KeyDef> = {
  'sso.enabled': CORE(BOOL, 'restart', SSO_KEY),
  'sso.landingPageURL': CORE(SSO_URL_OR_NONE, 'restart', { ...SSO_KEY, valueCheck: landingPageProblem }),
  'sso.callbackBaseURL': CORE(SSO_URL_OR_NONE, 'restart', SSO_KEY),
  'sso.providers': CORE(SSO_PROVIDERS_VALUE, 'restart', { ...SSO_KEY, sensitive: true, replaces: true, secret: true })
};

export const CORE_SCHEMA: SchemaMap = Object.freeze({
  ...MAIL_KEYS_OF_CORE,
  ...SSO_KEYS_OF_CORE,
  // Placement: which scoped administrator grants cover the core.
  'core.hosting': CORE({ type: 'string', pattern: HOSTING_KEY }, 'live', { stepUp: true, platformScope: true }),
  // The access cache: read again by each process right after its load of the store (api-server
  // storeConfigBoot.ts, hfs-server application.ts, previews-server server.ts; the previews worker
  // takes a change at a restart of the service); at most 300 s (its reader's cap).
  'caching.isActive': CORE(BOOL, 'restart'),
  'caching.accessMaxAgeSeconds': CORE(INT(1, 300), 'restart'),
  // Read at each call by the API workers (methods/utility.ts, API.ts readCallLimits, streamLimits.ts,
  // eventsGetUtils.ts, checkUserCore.ts). A row cannot turn a limit off (0 stays a file line).
  'limits.batch.maxTotalItems': CORE(INT(1, 1000000), 'live'),
  'limits.requests.maxInflightPerUser': CORE(INT(1, 10000), 'live'),
  'limits.requests.maxInflightPerAccess': CORE(INT(1, 10000), 'live'),
  // They bound the administration calls too (their parameters): a row low enough to refuse a call of
  // two parameters would leave the core's rows writable from its shell only.
  'limits.json.maxDepth': CORE(INT(8, 1000), 'live'),
  'limits.json.maxObjectKeys': CORE(INT(100, 1000000), 'live'),
  'limits.streams.maxDepth': CORE(INT(1, 1000), 'live'),
  'limits.streams.maxPerAccount': CORE(INT(1, 1000000), 'live'),
  'limits.audit.maxConcurrentReadsPerAccess': CORE(INT(1, 100), 'live'),
  'limits.audit.maxReadWaitMs': CORE(INT(1000, 600000), 'live'),
  'limits.routing.unknownNamesPerClientPerMinute': CORE(INT(1, 100000), 'live'),
  // socket-io/Manager.ts reads them at each handshake, message and subscription; the message size is a server option.
  'socketIO.maxConnectionsPerAccess': CORE(INT(1, 100000), 'live'),
  'socketIO.maxConnectionsPerUser': CORE(INT(1, 100000), 'live'),
  'socketIO.maxInflightCallsPerConnection': CORE(INT(1, 100000), 'live'),
  'socketIO.maxScopesPerConnection': CORE(INT(1, 100000), 'live'),
  'socketIO.maxMessageBytes': CORE(INT(1024, 100000000), 'restart'),
  // Access requests (routes/reg/access.ts, read per request).
  'access.maxLiveRequestsPerIp': CORE(INT(1, 100000), 'live'),
  'access.unopenedRequestTtl': CORE(INT(30, 86400), 'live'),
  // The strict value only: a row closes them on a core, opening them again stays a file line.
  'access.openedOnlyByAuthPage': CORE({ enum: [true] }, 'live', STEP_UP),
  'access.requesterDisplay': CORE({ enum: ['off'] }, 'live', STEP_UP),
  'accesses.maxAliasesPerAccount': CORE(INT(1, 100000), 'live'),
  // Read at each access load (MethodContext attachManagingAccess). The strict value only: a row turns it
  // on for a core, turning it off again stays a file line.
  'accesses.childClip': CORE({ enum: ['enforce'] }, 'live', STEP_UP),
  // Read once by the master's purge job when it starts (accesses/deletionRecordsPurge.ts); 0 keeps them.
  // Owner only, and a row never keeps them shorter than this core's files.
  'accesses.deletionRecords.retentionDays': CORE(INT(0, 36500), 'host-restart',
    { stepUp: true, ownerOnly: true, localCheck: deletionRecordsRetentionCheck, lengthenOnlyLocal: true }),
  // The DNS server is built by the master. A row cannot turn a rate limit off (0 stays a file line).
  'dns.defaultTTL': CORE(INT(30, 86400), 'host-restart'),
  'dns.responseRateLimit.perSecond': CORE(INT(1, 100000), 'host-restart', STEP_UP),
  'dns.responseRateLimit.slip': CORE(INT(0, 10), 'host-restart', STEP_UP),
  'dns.responseRateLimit.missesPerSecond': CORE(INT(1, 1000000), 'host-restart', STEP_UP),
  // The master forks the workers (a restart of the workers keeps their number); the API workers
  // dispatch previews as the master decided at its start (PRYV_PREVIEWS_WORKER).
  'cluster.apiWorkers': CORE(INT(1, 64), 'host-restart', STEP_UP),
  'cluster.hfsWorkers': CORE(INT(0, 16), 'host-restart', STEP_UP),
  'cluster.previewsWorker': CORE(BOOL, 'host-restart', STEP_UP),
  // platform/src/Platform.ts, at each cache insert.
  'cluster.userCoreCache.positiveTtlMs': CORE(INT(0, 600000), 'live'),
  'cluster.userCoreCache.negativeTtlMs': CORE(INT(0, 600000), 'live'),
  // Compiled once per process, after its load of the store (API: storeConfigBoot.ts; HFS; the
  // previews worker, which takes a change at a restart of the service).
  'http.trustedProxies': CORE({ type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 100 } }, 'restart',
    { stepUp: true, ownerOnly: true, valueCheck: trustedProxiesProblem }),
  'http.responseIdleTimeoutMs': CORE(INT(1000, 3600000), 'restart'),
  // The master's integrity monitor (integrityMonitor.ts): a minute to a day. A row cannot turn the check off
  // (0 stays a file line).
  'storages.platform.integrityCheckIntervalMs': CORE(INT(60000, 86400000), 'host-restart'),
  // api-server/src/storeConfigBoot.ts, at the start of each API worker. A row cannot turn the limit off (0 stays a file line).
  'auth.passwordCheckConcurrency': CORE(INT(1, 64), 'restart', STEP_UP),
  'auth.passwordCheckQueue': CORE(INT(0, 10000), 'restart', STEP_UP),
  // Read by the previews worker when it starts (a restart of the workers does not replace it).
  'eventFiles.previewsMaxInputPixels': CORE(INT(1000000, 1000000000), 'host-restart'),
  'eventFiles.previewsRenderConcurrency': CORE(INT(1, 16), 'host-restart'),
  // MethodContext.ts at each access expansion; a row turns the binding on, turning it off stays a file line.
  'oauth.audienceBoundSessions': CORE({ enum: [true] }, 'live', { stepUp: true, ownerOnly: true }),
  // Read when each process sets up its logger (boiler logging.ts), before any row: through the boot
  // cache, at the next start of the workers (the master's at a restart of the service). A debug level
  // may log request details: a recent second factor. A row never hides warnings (`warn` at least, the
  // files may still say `error`): `logLevelFloorProblem`, checked at write, at each load and on the boot cache.
  'logs.console.level': CORE(logLevel(), 'restart', { stepUp: true, early: true, localCheck: earlyLocalCheck, valueCheck: logLevelFloorProblem }),
  'logs.file.level': CORE(logLevel(), 'restart', { stepUp: true, early: true, localCheck: earlyLocalCheck, valueCheck: logLevelFloorProblem })
});

/**
 * The keys a boot check of this release requires a value for
 * (config/plugins/config-validation.js: the service fields, the pages the
 * mails link to, required while those mails are on, and the trusted
 * applications). The value may come from the files, the boot cache or the
 * store: one missing at the checks waits for the store's load, one the boot
 * cache gave is checked again after it (platformConfig/deferred.ts), and a
 * file line equal to the row is `removable` with a caveat (filesReport.ts).
 * Removing the row is refused unless forced (API 409
 * `core-config-boot-required`, `bin/platform-config.js --force`): the
 * cores whose files lack the line lose the value at once.
 */
export const BOOT_REQUIRED_KEYS: readonly string[] = Object.freeze([
  'service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes',
  'auth.passwordResetPageURL', 'auth.emailVerificationPageURL', 'auth.trustedApps'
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

const SECRET = 'secret: opens the store, a database or other secrets, or is not sealed in the store yet: stays in the configuration files';
const SERVICE_OTHERS = 'not scheduled: the other service.* values (derived at boot, per core, or not editable yet)';
const YAML_MFA_MODE = 'YAML-only by decision: the legacy SMS-only selector; removing it is a per-core migration';
const MFA_ENROLMENTS = 'not in the store: a change breaks every enrolled authenticator';
const MFA_CAPTURED = 'not in the store yet: captured by the cached second-factor service of each worker';
const LEAF_KEYS = 'held by its leaf keys in the schema (an object row would merge with the local value); its other leaves stay in the files';
const DNS_SETTINGS = 'not in the store yet: the DNS settings are decided with the DNS records';
const SYSTEM_STREAMS = 'not in the store yet: custom system streams need their own decision';
const NOT_DECIDED = 'not in the store yet: not decided';
const YAML_MAIL_TRANSPORT = 'YAML-only by decision: selects or tunes the mail transport, whose address and credentials are rows of each core (the credentials sealed)';
const MAIL_LANGUAGE = 'not in the store: captured by the mail component at the first send of each worker and read by the master\'s boot check (not yet)';
const YAML_ISSUER = 'YAML-only by decision: the OAuth issuer; a change ends refresh chains and the discovery document keeps the value read when the routes mount';
const REVOCATION_HORIZON = 'not in the store: also how long client and key revocations are kept (lowering it could make a revoked client work again); needs a lengthen-only rule first';
const READ_ONCE_ELSEWHERE = 'not in the store: read at each request by the API workers but once by the HFS worker and the socket server (not yet)';
const BEFORE_STORE_ROUTES = 'not in the store: read when the OAuth routes mount, before the platform store answers';
const NOT_READ = 'not in the store: no longer read (a boot warning only)';
const ADVERTISED = 'not in the store: advertised in the discovery document only, no check of the grants a core serves';
const METADATA_TEMPLATE = 'not in the store: the scope is checked against the OAuth extension\'s grammar only when the routes mount, and the audiences may name each core\'s own address';
const YAML_GUARDS = 'YAML-only by decision: wires the guards of the delegation namespace when the workers start (false opens the namespace)';
const OBJECT_KEY = 'held by the object key in the schema (oauth.developerTerms): url and version are written together';
const HOSTINGS_OBJECT = 'held by the object key in the schema (hostings): the hierarchy is written as a whole';
const YAML_LOOP = 'YAML-only by decision: the scheduling of the CMC retry loop and of each worker (per core)';
const YAML_TOPOLOGY = 'YAML-only by decision: topology, read at boot before the platform store';
const YAML_PII = 'YAML-only by decision: read before the storages, a change needs a data migration';
const YAML_OWN_ROWS = 'YAML-only by decision: has its own platform-store rows (bin/observability.js)';
const SITES_OBJECT = 'held by the object key in the schema (hostedSites): a proxied site is written whole, added to the files\' sites (a site of the files is changed in the files); a static site (a folder of one core) stays in its files';
const ROUTES_OBJECT = 'held by the object key in the schema (adapterRoutes): a route\'s names and paths, merged by name with the files\' routes; its upstream and limits stay in each core\'s files';
const YAML_KEY_SCOPE = 'YAML-only by decision: governs the admin key itself, set on each core';
const YAML_CODE = 'YAML-only by decision: loads code at boot';
const YAML_SOURCE = 'YAML-only by decision: where the service information is fetched from at boot';
const YAML_PEER_AUTH = 'YAML-only by decision: governs core-to-core authentication, read at boot';
const YAML_STORE_ACCESS = 'YAML-only by decision: how a core reaches the platform store, read at boot before the platform store';
const YAML_MOUNT = 'YAML-only by decision: mounts the managed store at boot, on every core alike';
const YAML_EVIDENCE = 'YAML-only by decision: governs the record of the administrators\' own acts or the proof of erasures; a row written by an administration session could weaken it on every core';
const YAML_PRIVATE_NETWORK = 'YAML-only by decision: opens a core\'s private network (instance metadata included) to the calls the core makes; each core\'s network differs, and a row written by an administration session would open it on every core';
const YAML_REHASH = 'YAML-only by decision: changes how every stored checksum is computed (needs a migration), set on every core alike';
const LIST_ITEMS = 'held by the list key in the schema: its items are written with it, never one by one';
const BEFORE_STORE = 'not in the store yet: reconciled when each process starts the storages, before the platform store answers (a process on a stale list would drop the indexes it does not declare)';

const GROUPS: ReadonlyArray<[string, readonly string[]]> = [
  [SECRET, [
    'invitationTokens', 'auth.adminAccessKey', 'auth.keyRoot', 'auth.keyRootPrevious', 'auth.filesReadTokenSecret', 'services.mfa.methods.totp.secretsKey',
    'services.mfa.methods.totp.secretsKeyPrevious',
    'account.autoDeletion.transfer.identitySecretsKey', 'account.autoDeletion.transfer.identitySecretsKeyPrevious',
    'accountErasure.ledger.hmacKey', 'platform.piiHmacKey',
    'letsEncrypt.atRestKey', 'letsEncrypt.atRestKeyPrevious', 'custom.dataStores.*.settings'
  ]],
  [SECRET, ['cluster.peerKey']],
  [YAML_PEER_AUTH, ['cluster.peerAuth']],
  [SECRET, ['storages.engines.rqlite.auth.password']],
  [YAML_STORE_ACCESS, ['storages.engines.rqlite.auth.username']],
  [SERVICE_OTHERS, ['service.**']],
  [YAML_MFA_MODE, ['services.mfa.mode']],
  [MFA_ENROLMENTS, ['services.mfa.methods.totp.digits', 'services.mfa.methods.totp.periodSeconds']],
  [MFA_CAPTURED, ['services.mfa.methods.totp.issuer', 'services.mfa.methods.totp.driftSteps', 'services.mfa.sessions.**']],
  [LEAF_KEYS, [
    'oauth.clientRegistration.**', 'versioning.**', 'uploads.**', 'webhooks.**', 'accessTracking.**', 'user-account.**',
    'updates.**', 'account.**', 'services.email.*', 'services.email.from.**', 'cmc.**', 'delegation.**', 'sharedSecrets.**',
    'auth.passwordAttempts.**', 'services.mfa.attempts.**', 'services.mfa.methods.sms.sendLimits.**', 'integrity.**',
    'limits.account.**', 'limits.fields.**', 'limits.accesses.**'
  ]],
  [YAML_EVIDENCE, ['audit.active', 'audit.onUserDelete', 'audit.chain.active', 'audit.chain.checkpoint.everyRows', 'audit.chain.checkpoint.everySeconds',
    'accountErasure.ledger.enabled']],
  [YAML_PRIVATE_NETWORK, ['webhooks.allowedPrivateHosts', 'cmc.allowedPrivateHosts']],
  [YAML_REHASH, ['integrity.algorithm']],
  [YAML_MAIL_TRANSPORT, ['services.email.method', 'services.email.mergeLanguage']],
  [MAIL_LANGUAGE, ['services.email.defaultLang']],
  [YAML_ISSUER, ['oauth.issuer', 'oauth.perUserIssuer']],
  [REVOCATION_HORIZON, ['oauth.refreshTokenAbsoluteTTL']],
  [READ_ONCE_ELSEWHERE, ['oauth.dpop.clockSkewSeconds', 'oauth.dpop.keyRevokeCheckSeconds', 'oauth.clientRevokeCheckSeconds']],
  [BEFORE_STORE_ROUTES, ['oauth.extensionHookTimeoutMs']],
  [NOT_READ, ['oauth.audAllowList', 'oauth.requireAppAccountMfa']],
  [ADVERTISED, ['oauth.grantTypesSupported']],
  [METADATA_TEMPLATE, ['oauth.clientMetadataDocuments.client.scope', 'oauth.clientMetadataDocuments.client.allowedAudiences']],
  [YAML_GUARDS, ['delegation.active']],
  [OBJECT_KEY, ['oauth.developerTerms.url', 'oauth.developerTerms.version']],
  [HOSTINGS_OBJECT, ['hostings.**']],
  [YAML_LOOP, [
    'cmc.retryLoop.enabled', 'cmc.retryLoop.startScheduler', 'cmc.retryLoop.intervalMs', 'cmc.retryLoop.perUserLimit',
    'cmc.memberAccess.maxInFlightPerMembership', 'cmc.memberAccess.sweepIntervalMs'
  ]],
  [DNS_SETTINGS, ['dns.domain', 'dns.staticEntries.**']],
  [SYSTEM_STREAMS, ['custom.systemStreams.**']],
  [YAML_TOPOLOGY, ['dnsLess.**']],
  [YAML_PII, ['platform.piiMode', 'platform.piiAlgorithm']],
  [YAML_OWN_ROWS, [
    'observability.enabled', 'observability.provider', 'observability.appName', 'observability.logLevel',
    'observability.otlp.endpoint', 'observability.otlp.flushIntervalSeconds',
    // Sealed in its own row, bound to the endpoint it was entered for (write-only API, bin/observability.js).
    'observability.otlp.headers'
  ]],
  [SITES_OBJECT, [
    'hostedSites.*.proxy', 'hostedSites.*.headers.**', 'hostedSites.*.frameAncestors', 'hostedSites.*.hsts', 'hostedSites.*.forwardQuery'
  ]],
  [ROUTES_OBJECT, ['adapterRoutes.*.paths']],
  [YAML_KEY_SCOPE, ['auth.adminAccessKeyScope']],
  [YAML_CODE, ['custom.dataStores', 'custom.dataStores.*.id', 'custom.dataStores.*.name', 'custom.dataStores.*.path']],
  [YAML_SOURCE, ['serviceInfoUrl']],
  [YAML_MOUNT, ['managedStorage.active']],
  [LIST_ITEMS, ['managedStorage.userAccess.permissions.**']],
  [BEFORE_STORE, ['storages.contentIndexes.**']],
  [NOT_DECIDED, ['reporting.**']]
];

/**
 * Patterns of `classification.ts` rules of scope `platform` that are not in
 * `SCHEMA`, with the reason. A pattern here covers the rule patterns it
 * matches (`oauth.**` covers every `oauth.` rule not listed on its own).
 */
export const NOT_IN_STORE: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  GROUPS.flatMap(([reason, patterns]) => patterns.map((p) => [p, reason]))
));

/**
 * The keys that never enter the platform store, whatever a later release
 * seals there (classification patterns, both scopes): what opens or reaches
 * the store, the database and object-store credentials, the key roots (they
 * open the secret rows themselves), the at-rest and ledger keys, the
 * core-to-core and file tokens, the per-core state keys, and what runs code
 * or names a file. No key of either schema may match one (a unit test).
 */
export const NEVER_IN_STORE: Readonly<Record<string, string>> = Object.freeze({
  'storages.engines.rqlite.auth.username': 'opens the platform store',
  'storages.engines.rqlite.auth.password': 'opens the platform store',
  'storages.engines.rqlite.tls.**': 'reaches the platform store',
  'platform.piiHmacKey': 'keys the platform store\'s identifiers',
  'storages.engines.postgresql.user': 'a database credential',
  'storages.engines.postgresql.password': 'a database credential',
  'storages.managed.postgresql.user': 'a database credential',
  'storages.managed.postgresql.password': 'a database credential',
  'storages.engines.s3.accessKeyId': 'an object-store credential',
  'storages.engines.s3.secretAccessKey': 'an object-store credential',
  'storages.engines.influxdb.**': 'a database and its credentials',
  'auth.keyRoot': 'a key root: opens the secret rows',
  'auth.keyRootPrevious': 'a key root (the previous one)',
  'auth.adminAccessKey': 'a key root (legacy derivation) and the administrator key',
  'core.secretsKey': 'a key root: opens the secret rows of this core',
  'letsEncrypt.atRestKey': 'an at-rest key',
  'letsEncrypt.atRestKeyPrevious': 'an at-rest key (the previous one)',
  'auth.accessTokensKey': 'an at-rest key',
  'services.mfa.methods.totp.secretsKey': 'an at-rest key',
  'services.mfa.methods.totp.secretsKeyPrevious': 'an at-rest key (the previous one)',
  'account.autoDeletion.transfer.identitySecretsKey': 'an at-rest key',
  'account.autoDeletion.transfer.identitySecretsKeyPrevious': 'an at-rest key (the previous one)',
  'accountErasure.ledger.hmacKey': 'a ledger key',
  'cluster.peerKey': 'a core-to-core key',
  'auth.filesReadTokenSecret': 'a file token key',
  'oauth.stateKey': 'a per-core state key',
  'sso.stateKey': 'a per-core state key',
  'setup.codeHash': 'a per-core state key',
  'custom.dataStores.*.settings': 'runs code',
  'logs.custom.settings': 'runs code',
  'audit.chain.checkpoint.anchorCommand': 'runs a command',
  'audit.chain.checkpoint.privateKeyFile': 'names a file',
  'oauth.signingKeys.*.privateKeyFile': 'names a file'
});
