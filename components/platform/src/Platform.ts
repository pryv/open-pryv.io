/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { ConfigLike as Config } from '@pryv/boiler';
import type { PlatformDB, CoreInfo, DnsRecord } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
const require = createRequire(import.meta.url);

const crypto = require('crypto');

const { getLogger, getConfig } = require('@pryv/boiler');
const logger = getLogger('platform');
const AtRestEncryption = require('business/src/acme/AtRestEncryption.ts');
const { OTLP_HEADERS_ROW, headersKey, headersKeys, openHeadersWithAny, sealHeaders, headersApply, headersFingerprint } = require('business/src/observability/otlpHeaders.ts') as typeof import('../../business/src/observability/otlpHeaders.ts');
const { readKeyRoot, readKeyRootPreviousForPlatformRows } = require('business/src/keys/keyRoot.ts') as typeof import('../../business/src/keys/keyRoot.ts');
const { closedOf } = require('business/src/admin/coreAvailability.ts') as typeof import('../../business/src/admin/coreAvailability.ts');

const errors = require('errors').factory;
const { ErrorIds } = require('errors/src/ErrorIds.ts');
const { ErrorMessages } = require('errors/src/ErrorMessages.ts');

const getPlatformDB = require('./getPlatformDB.ts').default;
const { PiiHasher, DEFAULT_ALGORITHM: DEFAULT_PII_ALGORITHM, CASE_INSENSITIVE_FIELDS } = require('./PiiHasher.ts');
const { anyCaseLikeMatches } = require('storages/interfaces/platformStorage/anyCase.ts') as typeof import('../../../storages/interfaces/platformStorage/anyCase.ts');
const { isPlatformNoAnswer, isPlatformUnreachable } = require('storages/interfaces/platformStorage/noAnswer.ts') as typeof import('../../../storages/interfaces/platformStorage/noAnswer.ts');
/** How often a registration deferred at init (the platform store did not answer) is tried again. */
const REGISTRATION_RETRY_MS = 5000;

const platformCheckIntegrity = require('./platformCheckIntegrity.ts').default;

const reservedWords = new Set(require('./reserved-words.json').list);
// First path segments the core routes itself, outside any user. On a dnsLess
// core a user with one of these names would lose part of its own API to them
// (e.g. its batch call `POST /users` is the registration route). `adapter`
// is the prefix of the adapter routes, on every host in both topologies.
const ROUTE_SEGMENT_NAMES = new Set(['users', 'oauth2', 'previews', 'series', 'system', 'adapter']);
// The service hosts the embedded DNS answers (`reg.`, `access.`, `mfa.`, and
// `lsc.` for cluster discovery): an account under one of them would not be
// reachable at `<username>.<domain>`.
const DNS_SERVICE_NAMES = new Set((require('./coreIdentity.ts') as typeof import('./coreIdentity.ts')).DNS_SERVICE_NAMES);
// Ids the core uses for its own records, not accounts (`platform-trail`: the
// trail of the administration acts, audit storage). Refused for new names only,
// so the command-line tools that take an id or a name never meet both.
const INTERNAL_ACCOUNT_IDS = new Set(['platform-trail']);
// What a mail template prints for a variable the mail is not given (a
// templated address `https://${USERNAME}.<domain>/` in a mail without
// USERNAME): no new account takes such a host. `null` is in the word list.
const PRINTED_PLACEHOLDERS = new Set(['undefined']);

/**
 * First path segments of an account's own routes (`/<username>/events`). On a
 * platform with the username in the host, an account under such a name would
 * have that route of its own read as its root. Refused for a new account or a
 * new name; an account that holds one keeps working by path and restores.
 * The other ones (`account`, `audit`, `auth`, `mfa`, `profile`, `service`)
 * are in the reserved words list.
 */
const ACCOUNT_ROUTE_SEGMENTS = new Set([
  'access-info',
  'accesses',
  'delegations',
  'events',
  'oauth-apps',
  'oauth-publisher',
  'shared-secrets',
  'streams',
  'webhooks'
]);
// The shape of a minted alias: refused as a new username, so no account can
// take a name an alias may later be minted as.
const { ALIAS_SHAPE_RE } = require('business/src/users/aliasShape.ts');
// DNS labels with `--` in the 3rd and 4th positions are reserved by IDNA
// (RFC 5891 §4.2.3.1); `xn--` labels are punycode for a Unicode name.
const IDNA_RESERVED_LABEL_RE = /^..--/;
const { hostedSiteNames, advertisesSiteNames, rowSiteNames } = require('business/src/hostedSites.ts');
const { coreIdProblem, isValidCoreId, peerUrlProblem, insecurePeerUrlAllowed } = require('./coreIdentity.ts');
const { usableOtherCoreUrl } = require('utils/src/coreUrls.ts') as typeof import('../../utils/src/coreUrls.ts');
const { validateDnsRecord } = require('dns-server/src/recordValidation.ts');
const { issuerLabelUnderDomain } = require('oauth2/src/issuerHost.ts');
const { getAPIVersion } = require('middleware/src/project_version.ts');

/**
 * The platform's domain as the first core recorded it (insert-if-absent): a
 * core whose `dns.domain` differs reports `domainMismatch` on its core-info row.
 */
export const PLATFORM_IDENTITY_DOMAIN_KEY = 'platform-identity/dns.domain';

/**
 * Field name used when hashing a username as a key (i.e. when the
 * username itself is the PII being hashed, not when it's the value of
 * some other field). Centralised so the PiiHasher input is stable across
 * every call-site.
 */
const USERNAME_FIELD = 'username';
/** Key prefix of the name→core rows in the engines (`user-core/<username>`). */
const USER_CORE_ROW_PREFIX = 'user-core/';
/**
 * Key prefix of the unique-value rows in the engines
 * (`user-unique/<field>/<value>`, the row's value is its owner: see
 * storages/interfaces/platformStorage/userRowKey.ts).
 */
const USER_UNIQUE_ROW_PREFIX = 'user-unique/';
/** `consumedBy` of an invitation whose account was deleted: never a valid username. */
const { INVITATION_CONSUMER_DELETED } = require('./invitationConsumers.ts');

/** How often a multi-core core re-reads the other cores' URLs (as the embedded DNS does). */
const CORE_URL_REFRESH_INTERVAL_MS = 30_000;
/** The least time between two store reads a core URL miss triggers (the whole list, or one core's row). */
const CORE_URL_MISS_INTERVAL_MS = 3_000;

/** The hosting key of a core with no `core:hosting` (as `auth.hostings` lists it). */
const DEFAULT_HOSTING = 'default';
/** The hosting key of a core, as `auth.hostings` lists it and registration compares it. */
function hostingKeyOf (info: { hosting?: string | null }): string {
  return info.hosting || DEFAULT_HOSTING;
}
/**
 * How often the api-server re-reads the platform names its username-rewriter
 * skips (the embedded DNS re-reads its runtime records at the same pace).
 */
const PLATFORM_NAMES_REFRESH_INTERVAL_MS = 30_000;
/** Routing cache of name→core lookups (`cluster.userCoreCache`), see getUserCoreForRouting. */
const USER_CORE_CACHE_DEFAULTS = Object.freeze({ positiveTtlMs: 30_000, negativeTtlMs: 5_000 });
const USER_CORE_CACHE_MAX_ENTRIES = 50_000; // per map (found, missing)
/** Longer names are no username: read, never cached (the cache key is the name in cleartext mode). */
const USER_CORE_CACHE_MAX_NAME_LENGTH = 100;

function ttlOr (value: unknown, fallback: number): number {
  return (typeof value === 'number' && Number.isInteger(value) && value >= 0) ? value : fallback;
}

/**
 * Access layer over the platform-wide store (PlatformDB, rqlite-replicated to
 * every core): name→core rows, unique and indexed user fields, core info,
 * DNS records, invitation tokens, observability settings. Usernames and
 * unique values go through `hashFor` (HMAC tokens in `piiMode: hashed`).
 */
class Platform {
  #initialized: boolean;
  #initPromise: Promise<this> | null = null;
  #coreUrlRefreshTimer: ReturnType<typeof setInterval> | null = null;
  #platformNamesRefreshTimer: ReturnType<typeof setInterval> | null = null;
  #db!: PlatformDB;
  #config!: Config;
  initialized: boolean = false;
  // In-memory cache of coreId → public URL.
  #coreUrlCache: Map<string, string>;
  // The background re-read a cache miss started (one at a time), or null, and
  // when the last one started (at most one per CORE_URL_MISS_INTERVAL_MS).
  #coreUrlMissRefresh: Promise<void> | null = null;
  #coreUrlMissRefreshAt: number = 0;
  // resolveCoreUrl: core id -> when its row last gave no usable URL (not read
  // again within CORE_URL_MISS_INTERVAL_MS).
  #coreUrlRowMisses: Map<string, number> = new Map();
  // Hosted-site names reserved as usernames: this core's `hostedSites` keys
  // plus the `sites` advertised by every core-info row, so a core whose config
  // misses a name still refuses it. Refreshed with the core-info reads.
  #hostedSiteNames: Set<string> = new Set();
  // DNS names the platform answers itself, which take precedence over a
  // username: core ids, `dns.staticEntries` keys, runtime DNS record names,
  // and this core's OAuth issuer label when the issuer is under `dns.domain`.
  // Refreshed by refreshPlatformNames().
  #platformDnsNames: Set<string> = new Set();
  // Of those: the core ids, and the `dns.staticEntries` keys of every core
  // (a static entry may be moved to the platform store: see isStaticEntryName).
  #coreIdNames: Set<string> = new Set();
  #staticEntryNames: Set<string> = new Set();
  // The OAuth issuer labels of every core (refreshPlatformNames).
  #issuerLabels: Set<string> = new Set();
  #platformNamesReadAt: number = 0;

  // Null in `cleartext` mode (the opt-out; `default-config.yml` sets
  // `platform.piiMode: hashed`, and a config without the key reads as
  // cleartext); a PiiHasher instance when
  // `platform.piiMode === 'hashed'`. Wrapped by `hashFor(field, value)`:
  // every PlatformDB call that takes a PII argument routes through
  // that helper so `cleartext` mode is byte-identical to pre-hashing
  // behaviour while `hashed` mode swaps in HMAC-SHA-256 tokens.
  //
  // Chained-lookup contract: methods that return PII-shaped values
  // (e.g. `getUsersUniqueField` returns a username) return the row VALUE
  // exactly as PlatformDB holds it. In `cleartext` mode that is the
  // plaintext username; in `hashed` mode that is the HMAC token. Callers
  // that pass the result back into Platform for a chained lookup must
  // use the explicit pre-hashed variants (`*ByPreHashedUsername`) to
  // avoid double-hashing.
  #piiHasher: InstanceType<typeof PiiHasher> | null = null;
  // When `platform.piiMode === 'hashed'` was requested but `piiHmacKey`
  // is missing/blank, the throw is DEFERRED to the first PII operation
  // (hashFor / piiModeIsHashed-true call site). Init must stay successful
  // so CLI tools and tests that never touch PII paths can boot; same
  // failure surface for actual hashed operations, no surprise behaviour.
  // Servers never get this far without a key: the boot validator
  // (config/plugins/config-validation.js) refuses to start them.
  #piiInitError: Error | null = null;

  // Lazy HMAC(username) → cleartext-username map for THIS core's local
  // users (built from usersLocalIndex). Powers reverse resolution in the
  // recovery flows; never replicated. Null until first built; rebuilt on
  // a miss. See resolveLocalUsernameFromToken.
  #reverseUsernameMap: Map<string, string> | null = null;

  // Routing cache: username token → { coreId (null = no mapping), expiresAt },
  // found and missing mappings apart. Insertion-ordered, so the oldest entry is
  // evicted first when full. Reads in flight per token; a generation bumped by
  // every user-core write of this process (see getUserCoreForRouting).
  #userCoreHits: Map<string, { coreId: string | null; expiresAt: number }> = new Map();
  #userCoreMisses: Map<string, { coreId: string | null; expiresAt: number }> = new Map();
  #userCoreReads: Map<string, Promise<string | null>> = new Map();
  #userCoreGeneration = 0;
  /** The hosting this process last wrote in this core's core-info row ('' none; null: never written). */
  #publishedHosting: string | null = null;

  constructor () {
    this.#initialized = false;
    this.#coreUrlCache = new Map();
  }

  /**
   * Every `getPlatform()` call lands here. The first call initialises; the
   * concurrent and later ones get the same promise, so none of them sees a
   * half-initialised platform. A failed initialisation can be retried.
   */
  async init () {
    if (this.#initPromise == null) {
      this.#initPromise = this.#initOnce().catch((err) => {
        this.stopCoreUrlRefresh(); // a failure after the refresh started must not leave it running
        this.#initPromise = null;
        this.#initialized = false;
        this.initialized = false;
        throw err;
      });
    }
    return await this.#initPromise;
  }

  async #initOnce () {
    this.#initialized = true;
    this.initialized = true; // public mirror of #initialized (no reader in this repository)
    this.#config = await getConfig();
    this.#db = await getPlatformDB();
    if (!this.#db) {
      throw new Error('Platform.init: getPlatformDB() returned undefined. ' +
        'Call `await require("storages").init(config)` before getPlatform(); ' +
        'storages.platformDB is the singleton this class depends on.');
    }

    this.#initPiiHasher();

    // Register this core in PlatformDB so other cores can discover it. In a
    // process that may start while the store does not answer (`storages.init`:
    // a worker of a running master, a master started on its boot cache), a
    // store that does not answer defers the registration (`#deferRegistration`):
    // nothing is written before the core-info row was read, so a closed core
    // is never reopened.
    let deferred = false;
    try {
      await this.registerSelf();
    } catch (err) {
      if (!this.#mayStartWithoutStore() || !isPlatformUnreachable(err)) throw err;
      deferred = true;
    }

    // Load all known core URLs into the in-memory cache so
    // `coreIdToUrl()` can answer synchronously even when explicit
    // `core.url` overrides are in play (DNSless multi-core). Deferred with the
    // registration (which reads them again) in such a process.
    try {
      await this._readCoreUrlsAtInit();
    } catch (err) {
      if (!this.#mayStartWithoutStore() || !isPlatformUnreachable(err)) throw err;
      deferred = true;
    }
    // The names an account may not take, for the checks that do not re-read
    // them first (auth.usernameCheck); a failure leaves the next refresh to it.
    await this.refreshPlatformNames().catch((err: Error) => logger.warn('could not read the platform names: ' + err.message));

    if (deferred) {
      this.#deferRegistration();
      return this;
    }
    // Re-key any legacy raw-keyed invitation tokens to their hash (idempotent),
    // then seed from config (writes hashed keys).
    await this.#migrateInvitationTokensToHashedKeys();
    await this.#seedInvitationTokens();

    return this;
  }

  /** The retry of a deferred registration (`#deferRegistration`), null when none runs. */
  #registrationTimer: NodeJS.Timeout | null = null;
  /** A registration deferred at init waits (with or without its timer). */
  #registrationPending = false;
  /** The deferred registration is not tried by a timer: its owner runs it (`completeDeferredRegistration`). */
  #registrationHeld = false;

  /**
   * A registration this process defers is not tried by a timer of its own: its
   * owner runs `completeDeferredRegistration` when it decides (the master of a
   * start without the store: only after its key-root check matched, so nothing
   * is written to the store before that verdict). Call before the first
   * `getPlatform()`.
   */
  holdDeferredRegistration (): void {
    this.#registrationHeld = true;
  }

  /** Whether this process may start while the platform store does not answer (`storages.init`). */
  #mayStartWithoutStore (): boolean {
    try {
      return require('storages').platformStoreAtInit().mayNotAnswer === true;
    } catch {
      return false;
    }
  }

  /** Whether the registration of this core waits for the platform store (deferred at init). */
  get registrationDeferred (): boolean {
    return this.#registrationPending;
  }

  /**
   * The store did not answer the registration at init: tried again every
   * `REGISTRATION_RETRY_MS` (an unref'd timer) until it succeeds, with the
   * invitation-token steps of the init, unless held (`holdDeferredRegistration`).
   * One warning now, one line when done.
   */
  #deferRegistration (): void {
    this.#registrationPending = true;
    if (this.#registrationHeld) {
      logger.warn('[platform] this core is not registered yet: the platform store does not answer (registered once its key root is checked)');
      return;
    }
    logger.warn('[platform] this core is not registered yet: the platform store does not answer (tried again every ' +
      Math.round(REGISTRATION_RETRY_MS / 1000) + ' s)');
    let busy = false;
    this.#registrationTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await this.completeDeferredRegistration();
      } catch (err) {
        if (!isPlatformUnreachable(err)) logger.warn('[platform] the deferred registration of this core failed (tried again): ' + (err as Error).message);
      } finally {
        busy = false;
      }
    }, REGISTRATION_RETRY_MS);
    this.#registrationTimer.unref?.();
  }

  /**
   * Runs the registration deferred at init (`#deferRegistration`) now:
   * `registerSelf`, then the invitation-token steps. Throws as they do (the
   * timer tries again). Answers whether one was waiting.
   */
  async completeDeferredRegistration (): Promise<boolean> {
    if (!this.#registrationPending) return false;
    await this.registerSelf();
    await this.#migrateInvitationTokensToHashedKeys();
    await this.#seedInvitationTokens();
    if (this.#registrationTimer != null) clearInterval(this.#registrationTimer);
    this.#registrationTimer = null;
    this.#registrationPending = false;
    logger.info('[platform] this core is registered: the platform store answers again');
    return true;
  }

  /**
   * Initialise the PII hashing layer from config. Called once from init().
   *
   * `piiMode: hashed` without `piiHmacKey` is captured as a deferred error
   * (#piiInitError) rather than thrown at init time, so CLI tools and
   * tests that never touch PII paths can boot. The same descriptive error
   * surfaces at the first `hashFor()` or `piiModeIsHashed` call: a
   * silent cleartext fallback would defeat the operator's intent and is
   * never allowed.
   *
   * An unrecognised piiMode value IS thrown eagerly (typo in config,
   * always wrong).
   */
  #initPiiHasher () {
    const piiMode = this.#config.get('platform:piiMode') || 'cleartext';
    if (piiMode === 'cleartext') {
      this.#piiHasher = null;
      return;
    }
    if (piiMode !== 'hashed') {
      throw new Error(`Platform.init: platform.piiMode="${piiMode}" is not recognised; allowed values are "cleartext" | "hashed"`);
    }
    const pepper = this.#config.get('platform:piiHmacKey');
    if (typeof pepper !== 'string' || pepper === '' || pepper === 'REPLACE ME') {
      this.#piiInitError = new Error('Platform: platform.piiMode="hashed" requires platform.piiHmacKey to be set ' +
        '(base64 of exactly 32 random bytes). Generate with ' +
        '`node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"` ' +
        'and place the SAME value in every core\'s override-config.yml — or pass it ' +
        'via env var `platform__piiHmacKey=<base64>`.');
      this.#piiHasher = null;
      logger.warn('[platform] piiMode=hashed requested but piiHmacKey is missing — deferring throw until first PII operation');
      return;
    }
    // Cluster-wide algorithm (NOT per-token). Defaults to hmac-sha256; the
    // PiiHasher constructor rejects an unknown value. A future swap is a
    // coordinated re-migration + a flip of this key, cluster-wide.
    const algorithm = (this.#config.get('platform:piiAlgorithm') as string) || DEFAULT_PII_ALGORITHM;
    this.#piiHasher = new PiiHasher(pepper, algorithm);
    logger.info(`[platform] piiMode=hashed (algorithm=${algorithm}); PlatformDB stores hashed tokens for username + isUnique field values`);
  }

  /**
   * Apply the PII hash if `piiMode === 'hashed'`; pass through otherwise.
   *
   * Public so callers that need to compare a plaintext against a PlatformDB
   * row value (which may itself be hashed) can derive the comparison token
   * consistently with this layer's writes. In cleartext mode the input is
   * returned verbatim, not normalised (normalisation is part of the hashing
   * contract, not of cleartext storage); in hashed mode, the HMAC token of
   * the normalised value.
   *
   * Throws if init recorded a deferred config error (piiMode=hashed but no
   * pepper).
   */
  hashFor (field: string, value: string): string {
    if (this.#piiInitError != null) throw this.#piiInitError;
    if (this.#piiHasher == null) return value;
    return this.#piiHasher.hashFor(field, value);
  }

  /**
   * True when this core stores PlatformDB rows as HMAC tokens.
   *
   * Throws if init recorded a deferred config error: callers branching on
   * this getter MUST get the same loud failure they would have at boot.
   */
  get piiModeIsHashed (): boolean {
    if (this.#piiInitError != null) throw this.#piiInitError;
    return this.#piiHasher != null;
  }

  async checkIntegrity () {
    return await platformCheckIntegrity(this.#db, { hasher: this.#piiHasher });
  }

  // for tests only - called by repository
  async deleteAll () {
    await this.#writingUserCore(null, () => this.#db.deleteAll());
  }

  /**
   * Test-only dependency injection. Wires a fake or real PlatformDB (and an
   * optional PiiHasher) without booting the full storages stack, so the
   * per-value / enumeration behaviour can be unit-tested directly. NOT part
   * of the production surface: init() is the only supported wiring path.
   */
  _setDependenciesForTests (db: PlatformDB, hasher: InstanceType<typeof PiiHasher> | null = null, config: Config | null = null) {
    this.#db = db;
    this.#piiHasher = hasher;
    this.#piiInitError = null;
    if (config != null) this.#config = config;
    this.forgetUserCoreForRouting();
  }

  /** Test-only: the current PII hasher (null in cleartext mode), to put back after `_setDependenciesForTests`. */
  _piiHasherForTests (): InstanceType<typeof PiiHasher> | null {
    return this.#piiHasher;
  }

  /** Test-only: run the invitation-token key migration on demand (init() runs it at boot). */
  async _migrateInvitationTokensForTests (): Promise<void> {
    return this.#migrateInvitationTokensToHashedKeys();
  }

  /**
   * Get the row-value stored for an isUnique field. In cleartext mode that
   * value is the owning username; in hashed mode it is the HMAC-username
   * token (since `setUserUniqueField` hashed both sides on write). Callers
   * comparing the return against a plaintext username must route the
   * plaintext through `hashFor('username', ...)` first.
   */
  async getUsersUniqueField (field: string, value: string) {
    return await this.#db.getUsersUniqueField(field, this.hashFor(field, value));
  }

  /**
   * The account holding `value` (plaintext) of the unique `field`, as a lookup
   * answers it (which account holds this email address). The answer is in
   * storage form, as `getUsersUniqueField` gives it. In cleartext mode, for a
   * field compared in any case (`CASE_INSENSITIVE_FIELDS`: the email): the
   * owner of the row spelled exactly as asked when there is one; else the
   * single owner of the other spellings; else null (no row, or several
   * accounts holding other spellings, which only data written before the
   * any-case uniqueness can show). In hashed mode, and for a field compared as
   * written, the exact read (one row per normalised value already).
   */
  async getUniqueValueOwner (field: string, value: string): Promise<string | null> {
    const stored = this.hashFor(field, value);
    const rows = await this.getUniqueValueRows(field, stored);
    const exact = rows.find((row) => row.value === stored);
    if (exact != null) return exact.username;
    const owners = [...new Set(rows.map((row) => row.username))];
    return owners.length === 1 ? owners[0] : null;
  }

  /**
   * The owners (storage form) of the rows of the unique `field` that hold
   * `storedValue` (in storage form: in cleartext mode, the value as written).
   * In hashed mode, and for a field compared as written, the owner of its row
   * (a token is of the normalised value already). In cleartext mode, for a
   * field compared in any case (`CASE_INSENSITIVE_FIELDS`: the email), the
   * owners of every row that holds it in another case or with surrounding
   * spaces too (`User@x` and `user@x` are two rows), as hashed mode compares
   * it. Throws when the platform store cannot be read.
   */
  async getUniqueValueOwners (field: string, storedValue: string): Promise<string[]> {
    return [...new Set((await this.getUniqueValueRows(field, storedValue)).map((row) => row.username))];
  }

  /**
   * The rows behind `getUniqueValueOwners`: each spelling held (`value`, in
   * storage form) and its owner (`username`, in storage form). In cleartext
   * mode both are as written, which lets an operator tool name the holder of
   * another spelling.
   */
  async getUniqueValueRows (field: string, storedValue: string): Promise<Array<{ value: string, username: string }>> {
    if (this.#piiInitError != null) throw this.#piiInitError;
    if (this.#piiHasher != null || !CASE_INSENSITIVE_FIELDS.has(field) || typeof storedValue !== 'string') {
      const owner = await this.#db.getUsersUniqueField(field, storedValue);
      return owner == null ? [] : [{ value: storedValue, username: owner }];
    }
    const normalized = PiiHasher.normalize(field, storedValue);
    const rows = await this.#db.getUsersUniqueFieldAnyCase(field, normalized);
    return rows.filter((row) => PiiHasher.normalize(field, row.value) === normalized);
  }

  /**
   * For a caller that asks `getUniqueValueRows` for many values in a row (the
   * auto-deletion sweep, one account after the other): in cleartext mode, for
   * a field compared in any case, the field's rows read once, and a lookup
   * that answers each value as `getUniqueValueRows` would at the time of the
   * read (same normalisation, and the rows the engine's any-case query
   * selects). Null in hashed mode and for a field compared as written, where
   * `getUniqueValueRows` is one exact read already. Throws when the platform
   * store cannot be read.
   */
  async getUniqueValueIndex (field: string): Promise<UniqueValueIndex | null> {
    if (this.#piiInitError != null) throw this.#piiInitError;
    if (this.#piiHasher != null || !CASE_INSENSITIVE_FIELDS.has(field)) return null;
    const byNormalized = new Map<string, Array<{ value: string, username: string }>>();
    for (const row of await this.#db.getAllWithPrefix('user-unique/' + field + '/')) {
      if (row.isUnique !== true || row.field !== field || typeof row.value !== 'string') continue;
      const key = PiiHasher.normalize(field, row.value);
      const rows = byNormalized.get(key);
      if (rows == null) byNormalized.set(key, [{ value: row.value, username: row.username }]);
      else rows.push({ value: row.value, username: row.username });
    }
    return {
      rows (storedValue: string) {
        if (typeof storedValue !== 'string') return [];
        const normalized = PiiHasher.normalize(field, storedValue);
        return (byNormalized.get(normalized) ?? []).filter((row) => anyCaseLikeMatches(row.value, normalized));
      }
    };
  }

  /**
   * True when an account other than `ownerToken` holds `storedValue` of the
   * unique `field` (both in storage form), in any of its spellings
   * (`getUniqueValueOwners`).
   */
  async isUniqueValueHeldByAnother (ownerToken: string, field: string, storedValue: string): Promise<boolean> {
    return (await this.getUniqueValueOwners(field, storedValue)).some((owner) => owner !== ownerToken);
  }

  /**
   * True when an account holds `value` (plaintext) of the unique `field`, in
   * any of its spellings (`getUniqueValueOwners`): the answer of the checks
   * that tell whether a value is free (availability, reservations, a code or
   * a link to mail).
   */
  async isUniqueValueTaken (field: string, value: string): Promise<boolean> {
    return (await this.getUniqueValueOwners(field, this.hashFor(field, value))).length > 0;
  }

  /**
   * Before a unique value is claimed, in cleartext mode: true when another
   * account holds it in another spelling (another case, surrounding spaces),
   * which its own row does not show. Always false in hashed mode (one row per
   * normalised value) and for a field compared as written.
   */
  async #otherSpellingHeldByAnother (usernameToken: string, field: string, valueToken: string): Promise<boolean> {
    if (this.#piiHasher != null || !CASE_INSENSITIVE_FIELDS.has(field)) return false;
    return await this.isUniqueValueHeldByAnother(usernameToken, field, valueToken);
  }

  /**
   * Check uniqueness of operations against PlatformDB.
   * Used by repository.insertOne to gather all conflicts before throwing.
   */
  async checkUpdateOperationUniqueness (username: string, operations: PlatformOperation[]) {
    const uniquenessErrors: Record<string, string> = {};
    const usernameToken = this.hashFor(USERNAME_FIELD, username);
    for (const op of operations) {
      if (op.action !== 'delete' && op.isUnique) {
        const valueToken = this.hashFor(op.key, op.value as string);
        const owner = await this.#db.getUsersUniqueField(op.key, valueToken);
        if ((owner != null && owner !== usernameToken) || await this.#otherSpellingHeldByAnother(usernameToken, op.key, valueToken)) {
          uniquenessErrors[op.key] = op.value as string;
        }
      }
    }
    return uniquenessErrors;
  }

  /**
   * Update user fields in PlatformDB (unique + indexed).
   */
  async updateUser (username: string, operations: PlatformOperation[]) {
    const uniquenessErrors = await this.checkUpdateOperationUniqueness(username, operations);
    if (Object.keys(uniquenessErrors).length > 0) {
      throw (errors.itemAlreadyExists('user', uniquenessErrors));
    }
    await this.#applyOperations(username, operations);
  }

  /**
   * Atomically claim a unique (field, value) row for `usernameToken`: the row
   * is written only when absent, so of two concurrent claims exactly one wins
   * and an existing owner is never overwritten. A row the same user already
   * owns counts as claimed (idempotent: registration reserves before the
   * user insert re-applies its fields). Returns the stored value token.
   */
  async #claimUniqueValue (usernameToken: string, field: string, value: unknown): Promise<string> {
    const valueToken = this.hashFor(field, value as string);
    const claimed = !await this.#otherSpellingHeldByAnother(usernameToken, field, valueToken) &&
      await this.#db.setUserUniqueFieldIfNotExists(usernameToken, field, valueToken);
    if (!claimed) {
      throw (errors.itemAlreadyExists('user', { [field]: value }));
    }
    return valueToken;
  }

  /**
   * Apply operations to PlatformDB.
   *
   * In hashed mode: the `username` argument (still plaintext as received
   * from the caller) is hashed once into `usernameToken`; every comparison
   * and write below uses that token so the PlatformDB row VALUE for an
   * isUnique-field row is the HMAC username (matching what
   * `getUsersUniqueField` returns to chained callers). Unique-field
   * VALUES are hashed per-call with their own field as salt: distinct
   * fields holding the same plaintext never collide.
   *
   * Indexed-field values are non-PII routing/metadata (e.g. preferred
   * language) and stay cleartext; only the field's enumeration key
   * (username) gets hashed.
   */
  async #applyOperations (username: string, operations: PlatformOperation[]) {
    const usernameToken = this.hashFor(USERNAME_FIELD, username);
    for (const op of operations) {
      switch (op.action) {
        case 'create':
          if (op.isUnique) {
            if (!op.isActive) break;
            await this.#claimUniqueValue(usernameToken, op.key, op.value);
          } else {
            await this.#db.setUserIndexedField(usernameToken, op.key, op.value);
          }
          break;

        case 'update':
          if (!op.isActive) break;
          if (op.isUnique) {
            // Claim the new value first: a refused claim leaves the previous
            // value's row in place, so the account keeps its current address.
            const valueToken = await this.#claimUniqueValue(usernameToken, op.key, op.value);
            const previousToken = this.hashFor(op.key, op.previousValue ?? '');
            if (previousToken !== valueToken) {
              await this.#deleteUniqueValueIfOwner(op.key, previousToken, usernameToken);
            }
          } else {
            await this.#db.setUserIndexedField(usernameToken, op.key, op.value);
          }
          break;

        case 'delete':
          if (op.isUnique) {
            const valueToken = this.hashFor(op.key, op.value);
            if (!await this.#deleteUniqueValueIfOwner(op.key, valueToken, usernameToken)) {
              // Nothing of ours removed: refused when another account holds it.
              const existingValue = await this.#db.getUsersUniqueField(op.key, valueToken);
              if (existingValue !== null && existingValue !== usernameToken) {
                throw (errors.forbidden('unique field ' + op.key + ' with value ' + op.value + ' is associated to another user'));
              }
            }
          } else {
            await this.#db.deleteUserIndexedField(usernameToken, op.key);
          }
          break;

        default:
          throw new Error('Unknown action');
      }
    }
  }

  /**
   * Fully delete a user from PlatformDB.
   *
   * Discovers what's actually present by enumerating all PlatformDB entries
   * for the username and deleting each. Because it iterates rows (not field
   * names), it releases EVERY unique-field value the user owns, including
   * several values under one field (e.g. multiple verified emails), not just
   * a single derived value. Robust to runtime changes in
   * `accountStreams.{uniqueFieldNames,indexedFieldNames}`: those are mutable
   * module-level bindings rebound by `reloadForTests`:
   * a fixture user created under one systemStreams config can be removed
   * under another without leaking the custom-field entries.
   *
   * The `user` arg is no longer load-bearing but kept on the signature for
   * backwards compatibility with existing callers.
   */
  async deleteUser (username: string, _user: unknown) {
    await this.deleteUserRowsByPreHashedUsername(this.hashFor(USERNAME_FIELD, username));
    // The invitations it consumed stay consumed, without its name.
    await this.#reassignInvitations(username, INVITATION_CONSUMER_DELETED);
  }

  /**
   * Re-assign the invitations consumed by `username` to `to` (stored as is).
   * They name it by its token (see #invitationConsumer); in hashed mode the
   * rows written before that rule, which hold the plain username until
   * `bin/platform-pii-migrate.js` rewrites them, are re-assigned too.
   */
  async #reassignInvitations (username: string, to: string) {
    const consumer = this.#invitationConsumer(username);
    await this.#db.reassignInvitationConsumer(consumer, to);
    if (consumer !== username) await this.#db.reassignInvitationConsumer(username, to);
  }

  /**
   * The `consumedBy` an invitation row stores for `username`: its username
   * token, as on every other platform row, so hashed mode replicates no
   * plain username with the invitations (the admin listing shows the token).
   */
  #invitationConsumer (username: string): string {
    return this.hashFor(USERNAME_FIELD, username);
  }

  /**
   * The unique and indexed rows owned by a name, given in storage form (e.g.
   * a `getAllUserCores()` mapping key): deleted, or with `dryRun` only
   * counted. The name→core row and the invitations are left alone. Returns
   * the number of rows.
   *
   * `getAllForUser` returns entries whose `username` and (for unique fields)
   * `value` are stored exactly as written. In hashed mode those are HMAC
   * tokens: comparing or deleting them through `#applyOperations` (which
   * assumes plaintext inputs and would hash again) would double-hash and
   * silently miss every row, so they are matched and deleted directly
   * against the engine.
   */
  async deleteUserRowsByPreHashedUsername (usernameToken: string, options: { dryRun?: boolean } = {}): Promise<number> {
    const entries = await this.#db.getAllForUser(usernameToken);
    let count = 0;
    for (const entry of entries) {
      if (entry.username !== usernameToken) continue;
      if (entry.field == null || entry.field.startsWith('_')) continue;
      count++;
      if (options.dryRun === true) continue;
      if (entry.isUnique === true) {
        // `entry.value` is already in storage form (cleartext or HMAC).
        await this.#db.deleteUserUniqueField(entry.field, entry.value);
      } else {
        await this.#db.deleteUserIndexedField(usernameToken, entry.field);
      }
    }
    return count;
  }

  /**
   * Re-key all of a user's PlatformDB rows from `oldUsername` to
   * `newUsername` (the change-username flow), and the invitations it
   * consumed. Operates directly on the engine in storage form (like
   * {@link deleteUserRowsByPreHashedUsername}) to avoid double-hashing.
   *  - `username` unique-field: self-referential (its value IS the username) →
   *    delete the old (field,value) row, recreate it with the new value + owner;
   *  - other unique fields (email, alias, …): value unchanged → re-own to the
   *    new username token. Iterating rows (not field names) re-owns EVERY such
   *    value, including several values under one field (e.g. multiple verified
   *    emails), not just a single derived value;
   *  - indexed fields (language, appId, …): keyed by username → write under the
   *    new token, delete the old.
   * The name→core mapping (`user-core/`) is handled by the caller.
   * Caller must have verified `newUsername` is free (no atomic guard here).
   */
  async renameUser (oldUsername: string, newUsername: string) {
    const oldToken = this.hashFor(USERNAME_FIELD, oldUsername);
    const newToken = this.hashFor(USERNAME_FIELD, newUsername);
    const entries = await this.#db.getAllForUser(oldToken);
    for (const entry of entries) {
      if (entry.username !== oldToken) continue;
      if (entry.field == null || entry.field.startsWith('_')) continue;
      if (entry.isUnique === true) {
        if (entry.field === USERNAME_FIELD) {
          // The new self-row first: a failure in between leaves both rows
          // (the undo re-keys back and finds one), never none.
          await this.#db.setUserUniqueField(newToken, entry.field, this.hashFor(entry.field, newUsername));
          await this.#db.deleteUserUniqueField(entry.field, entry.value);
        } else {
          // value unchanged: just re-own to the new username token.
          await this.#db.setUserUniqueField(newToken, entry.field, entry.value);
        }
      } else {
        await this.#db.setUserIndexedField(newToken, entry.field, entry.value);
        await this.#db.deleteUserIndexedField(oldToken, entry.field);
      }
    }
    await this.#reassignInvitations(oldUsername, this.#invitationConsumer(newUsername));
  }

  // ----------------  Core identity (multi-core)  ----------------

  get coreId (): string {
    return (this.#config.get('core:id') as string) || 'single';
  }

  get coreUrl (): string | null {
    return (this.#config.get('core:url') as string) || null;
  }

  get isSingleCore (): boolean {
    return this.#config.get('core:isSingleCore') !== false;
  }

  get domain (): string | null {
    return (this.#config.get('dns:domain') as string) || null;
  }

  /**
   * Build the public URL for a core given its ID.
   *
   * Resolution order:
   *  1. In-memory cache populated from PlatformDB core info (`url` field), set
   *     by each core's `registerSelf()` when it has an explicit `core.url`
   *     (a peer row whose id or URL breaks the rules is left out).
   *  2. Derivation `https://<coreId>.<dns.domain>`.
   *  3. Without `dns.domain`: this core's `core.url`, for THIS core's id only.
   *     Another core whose row this core has not read yet (a core that joined
   *     less than a refresh ago) has no URL here: the empty string, and the
   *     cache is re-read in the background. Answering this core's own URL for
   *     it would send its requests (a registration forward) back here.
   * Always with a trailing `/`; the empty string for an invalid core id or
   * when none of these gives a URL (callers treat it as unusable, see
   * `usableCoreUrlOf`). `resolveCoreUrl` reads the store on a miss instead.
   *
   * Stays synchronous so its many call sites don't need a cascade rewrite.
   * The cache is refreshed on `init()`, after this core's `registerSelf()`,
   * and every 30 s on a multi-core core (`startCoreUrlRefresh`).
   */
  coreIdToUrl (coreId: string): string {
    // A malformed id would make the derived host whatever precedes a '/', '@'
    // or '#': answer the unusable empty URL instead.
    if (!isValidCoreId(coreId)) {
      logger.warn('coreIdToUrl: refusing invalid core id ' + JSON.stringify(coreId));
      return '';
    }
    if (this.#coreUrlCache.has(coreId)) return withTrailingSlash(this.#coreUrlCache.get(coreId));
    const domain = this.domain;
    if (domain != null) return withTrailingSlash('https://' + coreId + '.' + domain);
    if (coreId === this.coreId) return withTrailingSlash(this.coreUrl);
    this.#refreshCoreUrlsSoon();
    return '';
  }

  /**
   * `coreIdToUrl`, but a core id missing from the cache (no `dns.domain`) is
   * looked up in the platform store once (its core-info row, with the same
   * rules as the cache refresh) and cached when it carries a usable URL.
   * The empty string when the store has none either, or does not answer.
   */
  async resolveCoreUrl (coreId: string): Promise<string> {
    const known = this.coreIdToUrl(coreId);
    if (known !== '' || !isValidCoreId(coreId) || this.domain != null || coreId === this.coreId) return known;
    // A row read moments ago gave nothing usable: not read again yet (an
    // unauthenticated route must not turn each request into a store read).
    const missedAt = this.#coreUrlRowMisses.get(coreId);
    if (missedAt != null && Date.now() - missedAt < CORE_URL_MISS_INTERVAL_MS) return '';
    const miss = (): string => {
      if (this.#coreUrlRowMisses.size > 1000) this.#coreUrlRowMisses.clear();
      this.#coreUrlRowMisses.set(coreId, Date.now());
      return '';
    };
    let info: { id?: string, url?: string } | null = null;
    try {
      info = await this.#db.getCoreInfo(coreId);
    } catch (err) {
      logger.warn('resolveCoreUrl: could not read the core-info row of ' + coreId + ': ' + ((err as Error)?.message ?? err));
      return miss();
    }
    const url = info?.url;
    if (typeof url !== 'string' || url === '') return miss();
    const problem = peerUrlProblem(url, { allowInsecure: insecurePeerUrlAllowed(this.#config) });
    if (problem != null) {
      logger.warn('ignoring the URL of a core-info row: ' + problem);
      return miss();
    }
    this.#coreUrlRowMisses.delete(coreId);
    this.#coreUrlCache.set(coreId, url);
    return withTrailingSlash(url);
  }

  /**
   * Re-read the core URLs in the background (a miss of `coreIdToUrl`): one
   * read at a time, and at most one per CORE_URL_MISS_INTERVAL_MS.
   */
  #refreshCoreUrlsSoon (): void {
    if (this.#coreUrlMissRefresh != null || this.#db == null) return;
    if (Date.now() - this.#coreUrlMissRefreshAt < CORE_URL_MISS_INTERVAL_MS) return;
    this.#coreUrlMissRefreshAt = Date.now();
    this.#coreUrlMissRefresh = this._refreshCoreUrlCache()
      .catch((err: unknown) => {
        logger.warn('core URL cache refresh failed (previous URLs kept): ' + ((err as Error)?.message ?? err));
      })
      .finally(() => { this.#coreUrlMissRefresh = null; });
  }

  /**
   * Re-read the core URLs every `intervalMs` (default 30 s, the embedded DNS
   * refresh interval). The timer does not keep the process alive; a failed
   * read keeps the previous cache. Idempotent: a running timer is replaced.
   */
  startCoreUrlRefresh (intervalMs: number = CORE_URL_REFRESH_INTERVAL_MS): void {
    this.stopCoreUrlRefresh();
    this.#coreUrlRefreshTimer = setInterval(() => {
      this._refreshCoreUrlCache().catch((err: unknown) => {
        logger.warn('core URL cache refresh failed (previous URLs kept): ' + ((err as Error)?.message ?? err));
      });
    }, intervalMs);
    this.#coreUrlRefreshTimer.unref?.();
  }

  /**
   * The first read of the core URLs, at `init`. A core that joins or moves
   * later writes its row; a multi-core core refreshes periodically so it
   * learns its URL without a restart. There, a first read the platform
   * database does not answer is left to that timer (30 s); any other failure,
   * and any failure on a single core (no timer), stops the boot.
   */
  async _readCoreUrlsAtInit (): Promise<void> {
    if (this.isSingleCore) {
      await this._refreshCoreUrlCache();
      return;
    }
    try {
      await this._refreshCoreUrlCache();
    } catch (err) {
      if (!isPlatformNoAnswer(err)) throw err;
      logger.warn('could not read the core URLs, no answer from the platform database (the periodic refresh retries): ' + (err as Error).message);
    }
    this.startCoreUrlRefresh();
  }

  stopCoreUrlRefresh (): void {
    if (this.#coreUrlRefreshTimer != null) clearInterval(this.#coreUrlRefreshTimer);
    this.#coreUrlRefreshTimer = null;
  }

  /**
   * Reload the coreId → URL cache from PlatformDB. Idempotent.
   * Adds an entry only when a core info row carries an explicit `url`:
   * empty url means "fall through to derivation" so a core with neither an
   * override nor a domain doesn't poison the cache with `null`. Also
   * refreshes the hosted-site names advertised on the core-info rows.
   * Throws when the platform store cannot be read (the previous cache stays).
   */
  async _refreshCoreUrlCache () {
    const cores = await this.#db.getAllCoreInfos();
    const fresh = new Map();
    const allowInsecure = insecurePeerUrlAllowed(this.#config);
    for (const info of cores) {
      if (info && info.id && info.url) {
        // This core's own row comes from its validated config. A peer row
        // that breaks the rules is ignored (the URL falls back to derivation).
        if (info.id !== this.coreId) {
          const problem = coreIdProblem(info.id) ?? peerUrlProblem(info.url, { allowInsecure });
          if (problem != null) {
            logger.warn('ignoring the URL of a core-info row: ' + problem);
            continue;
          }
        }
        fresh.set(info.id, info.url);
      }
    }
    this.#coreUrlCache = fresh;
    this.#setHostedSiteNames(cores);
  }

  /**
   * Re-read the platform names every `intervalMs` (default 30 s), for the
   * api-server's username-rewriter, which skips them: a runtime DNS record
   * written on another core is learnt within one interval. The timer does not
   * keep the process alive; a failed read keeps the previous names and is
   * logged. Idempotent: a running timer is replaced.
   */
  startPlatformNamesRefresh (intervalMs: number = PLATFORM_NAMES_REFRESH_INTERVAL_MS): void {
    this.stopPlatformNamesRefresh();
    this.#platformNamesRefreshTimer = setInterval(() => {
      this.refreshPlatformNames().catch((err: unknown) => {
        logger.warn('platform names refresh failed (previous names kept): ' + ((err as Error)?.message ?? err));
      });
    }, intervalMs);
    this.#platformNamesRefreshTimer.unref?.();
  }

  stopPlatformNamesRefresh (): void {
    if (this.#platformNamesRefreshTimer != null) clearInterval(this.#platformNamesRefreshTimer);
    this.#platformNamesRefreshTimer = null;
  }

  /**
   * Re-read the names an account may not take: the hosted-site names
   * advertised by every core (plus this core's own), the core ids, the
   * `dns.staticEntries` keys and the OAuth issuer label of every core (this
   * core's from its configuration, the others' from their `dnsNames`; an
   * issuer host `<label>.<dns.domain>` answers the platform's endpoints,
   * never an account) and the runtime DNS record names. Registration
   * and the change-username flow call it so a name added on another core
   * after this one booted is still refused as a username. `maxAgeMs` > 0
   * skips the read when the last one is that recent (the public, advisory
   * username check); the paths that take a name re-read every time.
   */
  async refreshPlatformNames (maxAgeMs: number = 0): Promise<void> {
    if (maxAgeMs > 0 && Date.now() - this.#platformNamesReadAt < maxAgeMs) return;
    const cores = await this.#db.getAllCoreInfos();
    this.#setHostedSiteNames(cores);
    const names = new Set<string>([this.coreId.toLowerCase()]);
    const coreIds = new Set<string>([this.coreId.toLowerCase()]);
    const staticNames = new Set<string>(this.#localStaticEntryNames());
    const issuerLabels = new Set<string>();
    const localIssuer = this.#config == null ? null : issuerLabelUnderDomain(this.#config);
    if (localIssuer != null) issuerLabels.add(String(localIssuer).toLowerCase());
    for (const info of cores) {
      if (typeof info?.id === 'string') {
        names.add(info.id.toLowerCase());
        coreIds.add(info.id.toLowerCase());
      }
      const ownStatic = new Set<string>();
      if (Array.isArray(info?.staticNames)) {
        for (const name of info.staticNames) {
          if (typeof name === 'string' && name !== '') ownStatic.add(name.toLowerCase());
        }
      }
      // Every core's static entries and issuer label, as it advertises them
      // (see registerSelf), so a name only another core answers is refused too.
      // Its `dnsNames` that are not static entries are its issuer label.
      if (Array.isArray(info?.dnsNames)) {
        for (const name of info.dnsNames) {
          if (typeof name !== 'string' || name === '') continue;
          names.add(name.toLowerCase());
          if (!ownStatic.has(name.toLowerCase())) issuerLabels.add(name.toLowerCase());
        }
      }
      for (const name of ownStatic) staticNames.add(name);
    }
    this.#coreIdNames = coreIds;
    this.#staticEntryNames = staticNames;
    this.#issuerLabels = issuerLabels;
    for (const name of this.#localDnsNames()) names.add(name);
    for (const row of await this.#db.getAllDnsRecords()) {
      if (typeof row?.subdomain === 'string') names.add(row.subdomain.toLowerCase());
    }
    this.#platformDnsNames = names;
    this.#platformNamesReadAt = Date.now();
  }

  /**
   * This core's own platform names: its `dns.staticEntries` keys and its
   * OAuth issuer label under `dns.domain` (not gated on dns.active: a member
   * without a DNS of its own is still reached under the platform's domain),
   * lowercased, sorted. Advertised on its core-info row as `dnsNames`.
   */
  #localDnsNames (): string[] {
    if (this.#config == null) return [];
    const names = new Set<string>();
    const staticEntries = this.#config.get('dns:staticEntries');
    if (staticEntries != null && typeof staticEntries === 'object') {
      for (const name of Object.keys(staticEntries)) names.add(name.toLowerCase());
    }
    const issuerLabel = issuerLabelUnderDomain(this.#config);
    if (issuerLabel != null) names.add(String(issuerLabel).toLowerCase());
    return [...names].sort();
  }

  /** This core's `dns.staticEntries` keys, lowercased, sorted. */
  #localStaticEntryNames (): string[] {
    if (this.#config == null) return [];
    const staticEntries = this.#config.get('dns:staticEntries');
    if (staticEntries == null || typeof staticEntries !== 'object') return [];
    return [...new Set(Object.keys(staticEntries).map((name) => name.toLowerCase()))].sort();
  }

  /**
   * Records the platform's domain at the first boot of the first core
   * (insert-if-absent), and compares this core's `dns.domain` with it: true
   * when they differ (logged as an error; the core boots, a wrong record must
   * not stop it), false when equal, null when this core has no `dns.domain`
   * or the store did not answer.
   */
  async #checkPlatformDomain (): Promise<boolean | null> {
    const raw = this.#config.get('dns:domain');
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const domain = raw.trim().toLowerCase().replace(/\.$/, '');
    try {
      if (await this.#db.setPlatformKvIfAbsent(PLATFORM_IDENTITY_DOMAIN_KEY, JSON.stringify(domain))) return false;
      const recorded = await this.getRecordedPlatformDomain();
      if (recorded == null || recorded === domain) return false;
      logger.error(`dns.domain of this core (${JSON.stringify(domain)}) differs from the platform's domain recorded by its first core ` +
        `(${JSON.stringify(recorded)}): this core's names, certificates and account URLs do not match the other cores'. ` +
        'Set dns.domain to the platform\'s domain; changing a platform\'s domain is a migration, not a setting.');
      return true;
    } catch (err) {
      logger.warn('could not compare dns.domain with the platform\'s recorded domain: ' + (err instanceof Error ? err.message : String(err)));
      return null;
    }
  }

  /** The platform's domain as recorded by its first core, or null. */
  async getRecordedPlatformDomain (): Promise<string | null> {
    const raw = await this.#db.getPlatformKv(PLATFORM_IDENTITY_DOMAIN_KEY);
    if (raw == null) return null;
    try {
      const value = JSON.parse(raw);
      return typeof value === 'string' ? value : null;
    } catch {
      return raw;
    }
  }

  /**
   * Whether `name` is a `dns.staticEntries` key of this core or of any core
   * (as advertised on its core-info row), and not a core id: the record an
   * owner may write under it moves the entry to the platform store. As of the
   * last refreshPlatformNames().
   */
  isStaticEntryName (name: string): boolean {
    const lower = name.toLowerCase();
    if (this.#coreIdNames.has(lower) || DNS_SERVICE_NAMES.has(lower) || this.#hostedSiteNames.has(lower)) return false;
    return this.#staticEntryNames.has(lower);
  }

  /**
   * Whether the platform itself serves `<name>.<domain>` over TLS with its
   * own certificates: a core id, a service host (`reg`, `access`, `mfa`), a
   * hosted site, or the OAuth issuer label of any core. A CAA set at such a
   * name decides whether the platform's certificate for it renews. Static
   * entries and runtime records point elsewhere (their certificates are not
   * the platform's). As of the last refreshPlatformNames().
   */
  isPlatformTlsName (name: string): boolean {
    const lower = name.toLowerCase();
    if (lower === 'lsc') return false; // cluster discovery: a DNS name, no service behind it
    return DNS_SERVICE_NAMES.has(lower) || this.#coreIdNames.has(lower) || this.#hostedSiteNames.has(lower) || this.#issuerLabels.has(lower);
  }

  /**
   * Whether an account holds `name`, on any core. A new DNS record or core
   * id under that name would take the account's host (`<name>.<domain>`).
   */
  async isNameHeldByAccount (name: string): Promise<boolean> {
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    return await usersRepository.usernameExistsOnPlatform(name.toLowerCase());
  }

  #setHostedSiteNames (cores: CoreInfo[]) {
    const names = new Set<string>(this.#localHostedSiteNames());
    for (const info of cores) {
      if (info && Array.isArray(info.sites)) {
        for (const name of info.sites) {
          if (typeof name === 'string') names.add(name.toLowerCase());
        }
      }
    }
    this.#hostedSiteNames = names;
  }

  #localHostedSiteNames (): string[] {
    return this.#config == null ? [] : hostedSiteNames(this.#config);
  }

  /**
   * The site names `registerSelf` writes in this core's core-info row.
   * A process whose judgement of the sites a row of the platform store gives
   * decides it (the master, the API workers: `advertisesSiteNames`) writes
   * its names, the withheld ones left out. Any other process of the core (an
   * operator tool that initialises the platform, a worker before its own
   * checks, the HFS and previews workers, whose judgement serves their
   * username-rewriters only and may be a fail-closed one) cannot tell
   * whether an account holds a row site's name: it writes its files'
   * sites and keeps the names the row holds already, so it never advertises
   * again a name the master withheld (the account keeps its host), nor drops
   * a row site it does not read. The master's checks correct the row at its
   * boot and after each load. A partial configuration (no `getLocal`, no
   * row scope) writes its names as they are.
   */
  #advertisedSiteNames (stored: CoreInfo | null): string[] {
    const names = this.#localHostedSiteNames();
    if (advertisesSiteNames() || this.#config == null || typeof (this.#config as { getLocal?: unknown }).getLocal !== 'function') return names.sort();
    const rows: Set<string> = rowSiteNames(this.#config);
    const kept = new Set(names.filter((name) => !rows.has(name)));
    if (stored != null && Array.isArray(stored.sites)) {
      for (const name of stored.sites) if (typeof name === 'string') kept.add(name.toLowerCase());
    }
    return [...kept].sort();
  }

  /**
   * Register this core in PlatformDB on startup.
   * Other cores will discover it via getAllCoreInfos().
   * Includes `url` so DNSless multi-core deployments can advertise an
   * explicit core URL that other cores resolve via the in-memory cache.
   */
  async registerSelf () {
    if (!this.#db) {
      throw new Error('Platform.registerSelf: PlatformDB is not initialised. ' +
        'Call `await require("storages").init(config)` before getPlatform()/platform.init().');
    }
    // dns-active deployments rarely set core.ip explicitly (the config
    // wizard and the bootstrap bundle only carry dns.publicIp), yet the
    // embedded DNS answers the reserved service names (reg/access/mfa) and
    // `<coreId>.<domain>` from CoreInfo.ip; without this fallback those
    // names return empty answers while service/info still advertises them.
    const ip = (this.#config.get('core:ip') as string) ||
      (this.#config.get('dns:active') ? (this.#config.get('dns:publicIp') as string) : undefined) ||
      undefined;
    const availableFile = this.#config.get('core:available') !== false;
    const info: CoreInfo = {
      id: this.coreId,
      url: this.coreUrl || undefined, // advertise explicit URL for DNSless multi-core
      ip,
      ipv6: (this.#config.get('core:ipv6') as string) || undefined,
      cname: (this.#config.get('core:cname') as string) || undefined,
      hosting: (this.#config.get('core:hosting') as string) || undefined,
      // Set from the row read right before the write, below.
      available: availableFile
    };
    if (!availableFile) info.availableFile = false;
    // The names this core alone answers (static entries, issuer label):
    // every core refuses them as usernames and never reads them as an account.
    const dnsNames = this.#localDnsNames();
    if (dnsNames.length > 0) info.dnsNames = dnsNames;
    // The static entries alone: an owner may move one to the platform store.
    const staticNames = this.#localStaticEntryNames();
    if (staticNames.length > 0) info.staticNames = staticNames;
    // This core's release: a DNS write that a core of an earlier release would
    // drop (the bare domain's row, MX, CAA) is refused while one is listed
    // without it. And whether it runs a DNS server (the generated NS set).
    try {
      info.release = String(await getAPIVersion());
    } catch (err) {
      logger.warn('could not read this core\'s release: ' + (err instanceof Error ? err.message : String(err)));
    }
    if (this.#config.get('dns:active') === true) info.dns = true;
    // What this release reads that an earlier one does not: the signing-key acts refuse while a core lacks it.
    info.features = [require('business/src/platformConfig/signingKeysRow.ts').PLATFORM_SIGNING_KEYS_FEATURE];
    const mismatch = await this.#checkPlatformDomain();
    if (mismatch != null) info.domainMismatch = mismatch;
    // The fingerprints of the platform-wide secrets of this core's files: the
    // portal tells whether every core holds the same, no value leaves the core.
    const { secretFingerprints } = require('business/src/platformConfig/secretFingerprints.ts');
    const fingerprints = secretFingerprints(this.#config);
    if (Object.keys(fingerprints).length > 0) info.secretFingerprints = fingerprints;
    // Whether this core can seal its own secrets in the platform store (`core.secretsKey` set): the portal says it before a write.
    // With it the key check (8 hex characters, already in every row this core seals): two cores that publish
    // the same one hold the same key, and each opens the other's secrets (a copied configuration file).
    const { openingKey } = require('business/src/platformConfig/secrets.ts');
    const ownKey = openingKey('core', this.#config);
    info.secretsKey = ownKey != null;
    if (ownKey != null) info.secretsKeyCheck = ownKey.check;
    // Its node certificate (Raft TLS): the end of its validity, and whether this core holds the
    // cluster CA (`caHolder`, `caUrl`: where the other cores renew theirs).
    try {
      const { coreInfoCertFields } = require('business/src/bootstrap/nodeCertRenewer.ts');
      Object.assign(info, coreInfoCertFields(this.#config));
    } catch (err) {
      logger.warn('could not read this core\'s node certificate: ' + (err instanceof Error ? err.message : String(err)));
    }
    // Availability: `core.available: false` in the files always wins
    // (`availableFile`); otherwise an administrator's closure of the core
    // (`closed`, `system.cores.setAvailability`) is carried over the restart.
    // Read right before the write (a failed read fails the start: never
    // reopen a closed core silently). Core-info rows have no compare-and-set:
    // a closure written by another core between this read and the write below
    // (one round trip) is still lost; the cores list then shows the core open.
    const stored = await this.#db.getCoreInfo(this.coreId);
    const closed = closedOf(stored);
    // Advertise this core's hosted sites: the embedded DNS answers a site name
    // with the cores that list it, and every core reserves it as a username.
    // Decided on the same read (the names a process that has not judged the
    // row sites keeps: #advertisedSiteNames).
    const sites = this.#advertisedSiteNames(stored);
    if (sites.length > 0) info.sites = sites;
    info.available = availableFile && closed == null;
    if (closed != null) info.closed = closed;
    await this.#db.setCoreInfo(this.coreId, info);
    this.#publishedHosting = info.hosting ?? '';
    await this.#warnSharedSecretsKey(info.secretsKeyCheck);
    // Refresh the in-memory coreId→URL cache so this core's own entry is
    // visible immediately. Changes made by OTHER cores are picked up by the
    // periodic refresh (`startCoreUrlRefresh`, multi-core).
    await this._refreshCoreUrlCache();

    const { snapshot, hash } = this.getPlatformConfigSnapshot();
    logger.info('[platform-config-snapshot] coreId=' + this.coreId +
      ' hash=' + hash + ' ' +
      JSON.stringify(snapshot) +
      ' — these values MUST be identical across cores in a multi-core deployment. ' +
      'Compare hashes across core logs to detect drift.' + keyRootChangeSnapshotNote(previousRootRecorded(this.#config)));
    await this.#warnPlatformConfigOverrides();
  }

  /** Whether the shared `core.secretsKey` was reported by this process already (once). */
  #sharedSecretsKeyWarned = false;

  /**
   * Warns (once per process) when another core publishes the same check of
   * its `core.secretsKey` as this one: the two hold the same key, so a holder
   * of one core's files opens the other's secrets. Names the cores, never a key.
   */
  async #warnSharedSecretsKey (check: string | undefined): Promise<void> {
    if (check == null || this.#sharedSecretsKeyWarned || this.#db == null) return;
    try {
      const { sharedSecretsKeyCores } = require('business/src/platformConfig/secrets.ts');
      const shared: string[] = sharedSecretsKeyCores(await this.#db.getAllCoreInfos(), this.coreId, check);
      if (shared.length === 0) return;
      this.#sharedSecretsKeyWarned = true;
      logger.warn('[platform-config-secrets] core.secretsKey of core ' + this.coreId + ' is the same as on core(s) ' + shared.join(', ') +
        ' (a copied configuration file?), or a former core whose core-info row is still listed (once that row is removed, ' +
        '`node bin/platform-config.js core prune <coreId>` removes its rows): each core needs its own, or a holder of one core\'s files opens the other\'s secrets. ' +
        'Set a new random value on one of them (e.g. `openssl rand -base64 48`), restart it, then enter its secrets again (`bin/platform-config.js secrets status`).');
    } catch (err) {
      logger.warn('could not compare core.secretsKey with the other cores: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * Follows `core.hosting` when a row of this core in the platform store
   * changes it: after each load of the configuration scope in this process,
   * reads this core's core-info row as stored and writes it again
   * (`registerSelf`, which reads the row right before its write) when its
   * hosting differs from the one this process now reads, so the other cores
   * (registration, the hostings guard, the cores list) see the new hosting.
   * Compared with the stored row, not with what this process wrote last:
   * another process of the core (a worker starting) may have written the row
   * since. Called by the process that registers the core for good (the
   * master); one check at a time, a change seen meanwhile is handled at the
   * next load (the periodic check reloads in full every few checks).
   * Answers the removal of the listener.
   */
  followHostingRow (): () => void {
    const { onScopeLoaded } = require('business/src/platformConfig/index.ts');
    let running: Promise<void> | null = null;
    return onScopeLoaded(() => {
      if (this.#config == null || this.#db == null || this.#publishedHosting == null || running != null) return;
      const db = this.#db;
      const hosting = (this.#config.get('core:hosting') as string) || '';
      running = (async () => {
        const info = await db.getCoreInfo(this.coreId);
        // No row: the core was removed from the platform meanwhile, not this listener's to undo.
        if (info == null) return;
        const stored = info.hosting || '';
        if (stored === hosting) return;
        await this.registerSelf();
        logger.info(`[core-hosting] this core's hosting is now ${JSON.stringify(hosting || 'default')} (its core-info row held ${JSON.stringify(stored || 'default')}): the row is written again`);
      })()
        .catch((err: Error) => logger.warn('[core-hosting] the core-info row was not checked or written again (the next load retries): ' + err.message))
        .finally(() => { running = null; });
      return running;
    });
  }

  /**
   * One warning per platform-store row that hides a different value of this
   * core's files or environment (never for a key without a row). Best-effort:
   * a store that does not answer here is reported by the configuration load.
   */
  async #warnPlatformConfigOverrides (): Promise<void> {
    const config = this.#config as unknown as { getLocal?: (key: string) => unknown };
    if (typeof config.getLocal !== 'function') return; // a partial configuration (unit tests)
    try {
      const { localOverrides } = require('business/src/platformConfig/index.ts');
      for (const { key } of await localOverrides(this.#config, this.#db)) {
        logger.warn(`[platform-config-override] coreId=${this.coreId} key=${key}: the value held in the platform store replaces this core's local value (files or environment). Delete the store row to use the local value again.`);
      }
    } catch (err) {
      logger.debug('platform configuration overrides not checked: ' + (err as Error).message);
    }
  }

  /**
   * Build the deterministic snapshot of platform-wide config keys this core
   * observes. Mirrors the boot log so operators can cross-reference a
   * CLI read (e.g. `bin/observability.js show`) against the value
   * each core logs at startup. `auth.adminAccessKey` is surfaced only
   * as a short keyed fingerprint (see secretFingerprint), null when it or
   * the second secret (`auth.filesReadTokenSecret`) is unset: the secret
   * itself never leaves config. `auth.keyRoot`, the rqlite HTTP API credentials and
   * `cluster.peerKey` get one each, only when set (the hash of a platform
   * without them is unchanged), null without the second secret.
   * `hash` is the first 16 hex characters of the SHA-256 of the snapshot.
   */
  getPlatformConfigSnapshot () {
    const snapshot: Record<string, unknown> = {
      'dns.domain': this.#config.get('dns:domain') || null,
      'integrity.algorithm': this.#config.get('integrity:algorithm') || null,
      'versioning.deletionMode': this.#config.get('versioning:deletionMode') || null,
      'uploads.maxSizeMb': this.#config.get('uploads:maxSizeMb') || null
    };
    // Only when set, so the hash of a platform without hosted sites is unchanged.
    const siteNames = this.#localHostedSiteNames().sort();
    if (siteNames.length > 0) snapshot['hostedSites.names'] = siteNames;
    // Not the names this core advertises as `dnsNames` (static entries, issuer
    // label): they are per core by design, the snapshot must match across cores.
    const adminKey = this.#config.get('auth:adminAccessKey');
    const secondSecret = this.#config.get('auth:filesReadTokenSecret');
    snapshot['auth.adminAccessKey.fingerprint'] = adminKey && secondSecret ? secretFingerprint(ADMIN_KEY_FINGERPRINT_LABEL, String(adminKey), String(secondSecret)) : null;
    // The key root, only when set, so the hash of a platform without it is unchanged.
    const keyRoot = this.#config.get('auth:keyRoot');
    if (typeof keyRoot === 'string' && keyRoot.length > 0) {
      snapshot['auth.keyRoot.fingerprint'] = secondSecret ? secretFingerprint(KEY_ROOT_FINGERPRINT_LABEL, keyRoot, String(secondSecret)) : null;
    }
    // The cluster credentials, only when set, so the hash of a platform
    // without them is unchanged. The rqlite fingerprint covers the username
    // too: the leader checks both. `enforce` is per core (rollout), not here.
    const rqlitePassword = this.#config.get('storages:engines:rqlite:auth:password');
    if (typeof rqlitePassword === 'string' && rqlitePassword.length > 0) {
      const username = this.#config.get('storages:engines:rqlite:auth:username') || 'pryv';
      snapshot['storages.engines.rqlite.auth.fingerprint'] = secondSecret
        ? secretFingerprint(RQLITE_AUTH_FINGERPRINT_LABEL, String(username) + ':' + rqlitePassword, String(secondSecret))
        : null;
    }
    const peerKey = this.#config.get('cluster:peerKey');
    if (typeof peerKey === 'string' && peerKey.length > 0) {
      snapshot['cluster.peerKey.fingerprint'] = secondSecret
        ? secretFingerprint(PEER_KEY_FINGERPRINT_LABEL, peerKey, String(secondSecret))
        : null;
    }
    const peerAuth = this.#config.get('cluster:peerAuth');
    if (peerAuth != null && peerAuth !== '' && peerAuth !== 'adminKey') snapshot['cluster.peerAuth'] = String(peerAuth);
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify(snapshot))
      .digest('hex')
      .slice(0, 16);
    return { snapshot, hash };
  }

  /**
   * Get which core hosts a user.
   *
   * Takes a PLAINTEXT username; hashes internally when `piiMode='hashed'`.
   * Callers that already hold the hashed-username token (e.g. from
   * `getUsersUniqueField` in hashed mode) must use the explicit
   * `getUserCoreByPreHashedUsername` variant to avoid double-hashing.
   */
  async getUserCore (username: string) {
    return await this.#db.getUserCore(this.hashFor(USERNAME_FIELD, username));
  }

  /**
   * Variant of `getUserCore` for callers that already hold the hashed
   * token (e.g. as the return value of `getUsersUniqueField` in hashed
   * mode). In `cleartext` mode this is equivalent to `getUserCore`:
   * tokens and plaintexts coincide.
   */
  async getUserCoreByPreHashedUsername (usernameToken: string) {
    return await this.#db.getUserCore(usernameToken);
  }

  /**
   * `getUserCore` for routing only (the wrong-core check of every
   * `/{username}/*` request, the embedded DNS answer for `<username>.<domain>`),
   * cached in this process: a found mapping for `cluster.userCoreCache.positiveTtlMs`
   * (default 30 s), no mapping for `negativeTtlMs` (default 5 s). Requests for
   * random names then cost one PlatformDB read per name and window instead of
   * one per request; concurrent misses for one name share one read. Found and
   * missing mappings are kept apart, so a flood of unknown names does not evict
   * the known ones. A mapping this process writes or removes is never cached
   * from a read that overlapped the write; one changed by another core or
   * process is seen once the entry expires (an account moved to another core
   * is routed to its former core for up to positiveTtlMs). Names longer than
   * any username are read, never cached. 0 turns either cache off. Never use it
   * to decide whether a name is free: uniqueness checks read through `getUserCore`.
   */
  async getUserCoreForRouting (username: string): Promise<string | null> {
    const token = this.hashFor(USERNAME_FIELD, username);
    if (username.length > USER_CORE_CACHE_MAX_NAME_LENGTH) return await this.#db.getUserCore(token, 'routing');
    const now = Date.now();
    for (const map of [this.#userCoreHits, this.#userCoreMisses]) {
      const cached = map.get(token);
      if (cached != null && cached.expiresAt > now) return cached.coreId;
    }
    const pending = this.#userCoreReads.get(token);
    if (pending != null) return await pending;
    const generation = this.#userCoreGeneration;
    const read = (async () => {
      const coreId = await this.#db.getUserCore(token, 'routing');
      // A user-core write of this process ran meanwhile: the answer may predate it.
      if (generation === this.#userCoreGeneration) this.#cacheUserCore(token, coreId);
      return coreId;
    })();
    this.#userCoreReads.set(token, read);
    try {
      return await read;
    } finally {
      if (this.#userCoreReads.get(token) === read) this.#userCoreReads.delete(token);
    }
  }

  /**
   * The routing answer for `username` if this process holds it (no read):
   * the core id, null for a cached miss, undefined when not cached.
   */
  peekUserCoreForRouting (username: string): string | null | undefined {
    if (username.length > USER_CORE_CACHE_MAX_NAME_LENGTH) return undefined;
    const token = this.hashFor(USERNAME_FIELD, username);
    const now = Date.now();
    for (const map of [this.#userCoreHits, this.#userCoreMisses]) {
      const cached = map.get(token);
      if (cached != null && cached.expiresAt > now) return cached.coreId;
    }
    return undefined;
  }

  #cacheUserCore (token: string, coreId: string | null): void {
    const found = coreId != null;
    const key = found ? 'cluster:userCoreCache:positiveTtlMs' : 'cluster:userCoreCache:negativeTtlMs';
    const ttl = ttlOr(this.#config?.get(key), found ? USER_CORE_CACHE_DEFAULTS.positiveTtlMs : USER_CORE_CACHE_DEFAULTS.negativeTtlMs);
    const map = found ? this.#userCoreHits : this.#userCoreMisses;
    this.#userCoreHits.delete(token);
    this.#userCoreMisses.delete(token);
    if (ttl <= 0) return;
    if (map.size >= USER_CORE_CACHE_MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(token, { coreId, expiresAt: Date.now() + ttl });
  }

  /** Drop the routing cache: every entry, or the one of `usernameToken`; reads in flight are not cached. */
  forgetUserCoreForRouting (usernameToken?: string): void {
    this.#userCoreGeneration++;
    if (usernameToken == null) {
      this.#userCoreHits.clear();
      this.#userCoreMisses.clear();
      this.#userCoreReads.clear();
    } else {
      this.#userCoreHits.delete(usernameToken);
      this.#userCoreMisses.delete(usernameToken);
      this.#userCoreReads.delete(usernameToken);
    }
  }

  /** Runs a user-core write with the routing cache entry dropped before and after it. */
  async #writingUserCore<T> (usernameToken: string | null, write: () => Promise<T>): Promise<T> {
    this.forgetUserCoreForRouting(usernameToken ?? undefined);
    try {
      return await write();
    } finally {
      this.forgetUserCoreForRouting(usernameToken ?? undefined);
    }
  }

  /**
   * Resolve an HMAC username token back to its cleartext username, but
   * ONLY for users hosted on THIS core. The reverse map is derived from
   * this core's local user index (`usersLocalIndex.getAllByUsername()`),
   * which is per-core and never replicated, so cleartext usernames never
   * leave their home region. Used by the email→username / email→uid
   * recovery + password-reset flows, where PlatformDB hands back the
   * HMAC token and the home core must turn it back into the cleartext
   * username it owns.
   *
   * Cleartext mode: the token IS the plaintext, so this is identity.
   *
   * Lazy + self-healing: the map is built on first use and cached; a miss
   * triggers exactly one rebuild-and-retry so a just-registered local user
   * resolves without an explicit invalidation hook (recovery is rare, so
   * the rebuild cost is acceptable). Returns null when no local user owns
   * the token (i.e. the user is not hosted here).
   */
  async resolveLocalUsernameFromToken (usernameToken: string): Promise<string | null> {
    if (!this.piiModeIsHashed) return usernameToken;
    if (this.#reverseUsernameMap == null) await this.#buildReverseUsernameMap();
    let username = this.#reverseUsernameMap!.get(usernameToken);
    if (username == null) {
      // Stale cache (e.g. user registered after the map was built) →
      // rebuild once and retry before giving up.
      await this.#buildReverseUsernameMap();
      username = this.#reverseUsernameMap!.get(usernameToken);
    }
    return username ?? null;
  }

  async #buildReverseUsernameMap (): Promise<void> {
    const { getUsersLocalIndex } = require('storage');
    const usersLocalIndex = await getUsersLocalIndex();
    const byUsername: Record<string, string> = await usersLocalIndex.getAllByUsername();
    const map = new Map<string, string>();
    for (const username of Object.keys(byUsername)) {
      map.set(this.hashFor(USERNAME_FIELD, username), username);
    }
    this.#reverseUsernameMap = map;
  }

  /**
   * Set which core hosts a user. Plaintext input; hashed internally.
   */
  async setUserCore (username: string, coreId: string) {
    assertCoreId(coreId);
    const token = this.hashFor(USERNAME_FIELD, username);
    await this.#writingUserCore(token, () => this.#db.setUserCore(token, coreId));
  }

  /**
   * Atomically CLAIM a name→core mapping for `coreId`, but only when no row
   * holds the name yet (claim-or-confirm: an existing row already pointing at
   * `coreId` also counts as success, so retries and self-pointing rows are
   * idempotent). Returns false when the name is already claimed by a DIFFERENT
   * core. Plaintext input; hashed internally. Use this to reserve a username
   * against other cores during registration/rename; `setUserCore` (overwrite)
   * stays for legitimate re-assignment (admin move, migration, restore, alias).
   */
  async setUserCoreIfNotExists (username: string, coreId: string): Promise<boolean> {
    assertCoreId(coreId);
    const token = this.hashFor(USERNAME_FIELD, username);
    return await this.#writingUserCore(token, () => this.#db.setUserCoreIfNotExists(token, coreId));
  }

  /**
   * Variant of `setUserCore` for callers that already hold the hashed
   * username token (e.g. from `getAllUserCores()` mappings). In
   * `cleartext` mode this is equivalent to `setUserCore`.
   */
  async setUserCoreByPreHashedUsername (usernameToken: string, coreId: string) {
    assertCoreId(coreId);
    await this.#writingUserCore(usernameToken, () => this.#db.setUserCore(usernameToken, coreId));
  }

  /**
   * Remove a name→core mapping (e.g. when an alias is released). Plaintext
   * input; hashed internally. No-op if no mapping exists.
   */
  async deleteUserCore (username: string) {
    const token = this.hashFor(USERNAME_FIELD, username);
    await this.#writingUserCore(token, () => this.#db.deleteUserCore(token));
  }

  /**
   * Remove the name→core mapping of `username` only while it names `coreId`
   * (an atomic conditional delete): a row naming another core is kept.
   * Plaintext input; hashed internally. True when a row was removed.
   */
  async deleteUserCoreIfValue (username: string, coreId: string): Promise<boolean> {
    const token = this.hashFor(USERNAME_FIELD, username);
    return await this.#writingUserCore(token, () => this.#db.deleteCoreRowIfValue(USER_CORE_ROW_PREFIX, token, coreId));
  }

  /**
   * Variant of `deleteUserCore` for callers that already hold the hashed
   * username token (e.g. a `getAllUserCores()` mapping key). In `cleartext`
   * mode this is equivalent to `deleteUserCore`. Used by the reconciliation
   * pass, which deletes stale rows matched by token without a plaintext.
   */
  async deleteUserCoreByPreHashedUsername (usernameToken: string) {
    await this.#writingUserCore(usernameToken, () => this.#db.deleteUserCore(usernameToken));
  }

  // ---------------- Low-level field accessors (mode-aware) ----------------
  //
  // These public methods mirror the engine's PlatformDB surface but apply
  // the hashing transform on the way in. Callers that need fine-grained
  // PlatformDB access (e.g. the `/system/users` reservation routes and the
  // users repository's alias reservations) MUST go through these rather
  // than `require('storages').platformDB.*` directly, otherwise hashed
  // mode would drift between two write paths.

  /**
   * Atomically reserve a unique field: false if another user already owns
   * the (field, value) pair (in cleartext mode, for a field compared in any
   * case, also in another spelling); true when `username` owns it now.
   * Plaintext inputs; hashed internally.
   */
  async setUserUniqueFieldIfNotExists (username: string, field: string, value: string): Promise<boolean> {
    const usernameToken = this.hashFor(USERNAME_FIELD, username);
    const valueToken = this.hashFor(field, value);
    if (await this.#otherSpellingHeldByAnother(usernameToken, field, valueToken)) return false;
    return await this.#db.setUserUniqueFieldIfNotExists(usernameToken, field, valueToken);
  }

  /**
   * Write/overwrite a unique-field row. Plaintext inputs; hashed internally.
   */
  async setUserUniqueField (username: string, field: string, value: string): Promise<void> {
    await this.#db.setUserUniqueField(
      this.hashFor(USERNAME_FIELD, username),
      field,
      this.hashFor(field, value)
    );
  }

  /**
   * Remove a unique-field row by (field, value). Plaintext input; hashed
   * internally. No-op if no row matches.
   */
  async deleteUserUniqueField (field: string, value: string): Promise<void> {
    await this.#db.deleteUserUniqueField(field, this.hashFor(field, value));
  }

  // ---------------- Per-value unique-field operations ----------------
  //
  // Uniqueness rows are keyed `(field, value) -> owningUsername`, so a
  // single user can own SEVERAL rows for one field at once (e.g. more than
  // one verified email address). Each value is its own independent row;
  // there is no "one row per (user, field)" limit in the storage model.
  // The operations below are the explicit per-value primitives (reserve one
  // value, release one value owner-guarded, and enumerate every value a user
  // holds for a field) that callers use instead of assuming a user's field
  // maps to a single derived value.

  /**
   * Reserve ONE value under a (user, field) uniqueness namespace, atomically.
   * Thin, explicit wrapper over {@link setUserUniqueFieldIfNotExists} that
   * names the per-value intent. Plaintext inputs; hashed internally.
   * Returns true when the value is now owned by `username` (freshly reserved,
   * or already owned by the same user, so the call is idempotent); false when
   * another user already owns it (that row is left untouched).
   */
  async reserveUserUniqueValue (username: string, field: string, value: string): Promise<boolean> {
    return await this.setUserUniqueFieldIfNotExists(username, field, value);
  }

  /**
   * Release ONE value row under a (user, field) namespace, but ONLY when it
   * is owned by `username`. A row owned by another user (or an absent row) is
   * left untouched: this never deletes someone else's uniqueness claim.
   * Plaintext inputs; hashed internally. Returns true when a row owned by this
   * user was removed; false when nothing was removed.
   */
  async releaseUserUniqueValue (username: string, field: string, value: string): Promise<boolean> {
    return await this.#deleteUniqueValueIfOwner(field, this.hashFor(field, value), this.hashFor(USERNAME_FIELD, username));
  }

  /**
   * {@link releaseUserUniqueValue} for a caller that holds the owner in
   * storage form only (the HMAC token in hashed mode, as
   * {@link getUsersUniqueField} gives it), such as the row of an account that
   * no longer exists. `value` is plaintext; hashed internally.
   */
  async releaseUniqueValueOfStoredOwner (storedOwner: string, field: string, value: string): Promise<boolean> {
    return await this.#deleteUniqueValueIfOwner(field, this.hashFor(field, value), storedOwner);
  }

  /**
   * Delete the unique-value row (storage form) only while `usernameToken`
   * holds it, in one compare-and-delete statement: a row released and claimed
   * by another account between a read and the delete is never removed. True
   * when this call removed the row.
   */
  async #deleteUniqueValueIfOwner (field: string, valueToken: string, usernameToken: string): Promise<boolean> {
    return await this.#db.replacePlatformKvIfValue(USER_UNIQUE_ROW_PREFIX + field + '/' + valueToken, usernameToken, null);
  }

  /**
   * Enumerate EVERY value row a user owns for one unique field. This is the
   * mechanism delete / compensation / re-own paths use to find all of a
   * user's rows for a field, rather than assuming a single derived value.
   * Mirrors {@link deleteUserRowsByPreHashedUsername}'s enumeration (the
   * engine's `getAllForUser`, matched on the stored username token).
   *
   * Hashed-mode semantics: returns each row's VALUE exactly as PlatformDB
   * holds it, consistent with {@link getUsersUniqueField}. In cleartext mode
   * those are the plaintext values; in hashed mode they are the HMAC
   * value-tokens. HMAC is one-way, so cleartext values cannot be recovered
   * here: a caller that needs cleartext (e.g. to re-hash under a new pepper)
   * must hold its own plaintext source such as the account store.
   */
  async listUserUniqueValues (username: string, field: string): Promise<string[]> {
    const usernameToken = this.hashFor(USERNAME_FIELD, username);
    const entries = await this.#db.getAllForUser(usernameToken);
    const values: string[] = [];
    for (const entry of entries) {
      if (entry.isUnique !== true) continue;
      if (entry.field !== field) continue;
      if (entry.username !== usernameToken) continue;
      values.push(entry.value);
    }
    return values;
  }

  /**
   * Every unique and indexed row `username` owns, read only, in storage form:
   * a unique row's `value` as {@link listUserUniqueValues} gives it (HMAC
   * token in hashed mode), an indexed row's as written.
   */
  async listUserRows (username: string): Promise<Array<{ field: string, value: string, isUnique: boolean }>> {
    const usernameToken = this.hashFor(USERNAME_FIELD, username);
    const rows: Array<{ field: string, value: string, isUnique: boolean }> = [];
    for (const entry of await this.#db.getAllForUser(usernameToken)) {
      if (entry.username !== usernameToken || entry.field == null) continue;
      rows.push({ field: entry.field, value: entry.value, isUnique: entry.isUnique === true });
    }
    return rows;
  }

  /**
   * Write/overwrite an indexed (non-unique) field. The username key is
   * hashed; the field VALUE is non-PII routing metadata and stays
   * cleartext (consistent with `#applyOperations`).
   */
  async setUserIndexedField (username: string, field: string, value: string): Promise<void> {
    await this.#db.setUserIndexedField(this.hashFor(USERNAME_FIELD, username), field, value);
  }

  /**
   * Read an indexed field by (username, field). Plaintext username input;
   * hashed internally. Returns the stored cleartext value or null.
   */
  async getUserIndexedField (username: string, field: string): Promise<string | null> {
    return await this.#db.getUserIndexedField(this.hashFor(USERNAME_FIELD, username), field);
  }

  /**
   * Remove an indexed field row by (username, field). Plaintext username
   * input; hashed internally.
   */
  async deleteUserIndexedField (username: string, field: string): Promise<void> {
    await this.#db.deleteUserIndexedField(this.hashFor(USERNAME_FIELD, username), field);
  }

  // ---------------- Generic cluster-wide key/value (mode-agnostic) --------
  //
  // Thin pass-throughs to the engine's indefinite KV primitives. Typed
  // domain layers (oauth2 storage, accessIndex) own their key prefixes and
  // row shapes and consume these; going through the wrapper keeps every
  // PlatformDB write on one path. These store OPAQUE strings: any PII a
  // caller puts in a value is the caller's responsibility to hash (via
  // `hashFor`), exactly as the accessIndex layer does for usernames.

  async setPlatformKv (key: string, value: string): Promise<void> {
    await this.#db.setPlatformKv(key, value);
  }

  async getPlatformKv (key: string): Promise<string | null> {
    return await this.#db.getPlatformKv(key);
  }

  async deletePlatformKv (key: string): Promise<void> {
    await this.#db.deletePlatformKv(key);
  }

  async listPlatformKvKeys (prefix: string): Promise<string[]> {
    return await this.#db.listPlatformKvKeys(prefix);
  }

  async listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>> {
    return await this.#db.listPlatformKvEntries(prefix);
  }

  // Rows whose value is a core id (claim-or-confirm, see PlatformDB). Typed
  // layers own the prefix and the key (e.g. externalIdIndex for `ext-id/`).

  async claimCoreRow (prefix: string, key: string, coreId: string): Promise<boolean> {
    return await this.#db.claimCoreRow(prefix, key, coreId);
  }

  async getCoreRow (prefix: string, key: string): Promise<string | null> {
    return await this.#db.getCoreRow(prefix, key);
  }

  async deleteCoreRowIfValue (prefix: string, key: string, coreId: string): Promise<boolean> {
    return await this.#db.deleteCoreRowIfValue(prefix, key, coreId);
  }

  async moveCoreRows (prefix: string, fromCoreId: string, toCoreId: string): Promise<number> {
    if (prefix !== USER_CORE_ROW_PREFIX) return await this.#db.moveCoreRows(prefix, fromCoreId, toCoreId);
    return await this.#writingUserCore(null, () => this.#db.moveCoreRows(prefix, fromCoreId, toCoreId));
  }

  async getAllCoreRows (prefix: string): Promise<Array<{ key: string, coreId: string }>> {
    return await this.#db.getAllCoreRows(prefix);
  }

  /**
   * Get all user-to-core mappings.
   */
  async getAllUserCores () {
    return await this.#db.getAllUserCores();
  }

  /**
   * Get info for a specific core.
   */
  async getCoreInfo (coreId: string) {
    return await this.#db.getCoreInfo(coreId);
  }

  /**
   * Get all registered cores.
   */
  async getAllCoreInfos () {
    return await this.#db.getAllCoreInfos();
  }

  // --- Persistent DNS records --- //

  /**
   * Set a persistent DNS record (runtime-managed entries like ACME challenges).
   * Throws when the record is not one the embedded DNS serves. Only the
   * record is checked here: which names may be written (a static entry's
   * name, see isStaticEntryName; a name an account holds) is the callers'.
   *
   * DNS-record subdomains are operator infrastructure names (`_acme-challenge`,
   * `www`, static records), NOT user PII, so they are stored cleartext even
   * in `hashed` mode. (Usernames used as `<username>.<domain>` DNS names are
   * resolved through the hashed `user-core/` mapping via `getUserCore`, not
   * through this persistent-record store.)
   */
  async setDnsRecord (subdomain: string, records: DnsRecord) {
    const problems = validateDnsRecord(subdomain, records);
    if (problems.length > 0) {
      throw new Error(`Invalid DNS record for '${subdomain}': ${problems[0]}`);
    }
    await this.#db.setDnsRecord(subdomain, records);
  }

  async getDnsRecord (subdomain: string) {
    return await this.#db.getDnsRecord(subdomain);
  }

  async getAllDnsRecords () {
    return await this.#db.getAllDnsRecords();
  }

  async deleteDnsRecord (subdomain: string) {
    await this.#db.deleteDnsRecord(subdomain);
  }

  /**
   * Select a core for a new registration.
   * Single-core: returns self. Multi-core: least-users among available cores in the given hosting.
   * A hosting asked for that no available core serves refuses the registration
   * (cores of different hostings may fall under different rules: the account
   * is never placed under another one); with none asked, any available core,
   * else this one. Hostings are keyed as `auth.hostings` lists them
   * (`hostingKeyOf`: a core without `core:hosting` is the hosting `default`);
   * without a `hostings` configuration that listing offers `default` alone,
   * which then stands for any core.
   * @param [hosting] - hosting key (null or '' = any)
   */
  async selectCoreForRegistration (hosting: string | null): Promise<string> {
    if (this.isSingleCore) return this.coreId;

    // Get all registered cores, filter by hosting + availability
    const allCores = await this.#db.getAllCoreInfos();
    let candidates = allCores.filter((c: CoreInfo) => c.available !== false);
    const hostingsListed = (this.#config.get('hostings') as { regions?: unknown } | undefined)?.regions != null;
    const hostingAsked = hosting != null && hosting !== '' && (hostingsListed || hosting !== DEFAULT_HOSTING);
    if (hostingAsked) {
      candidates = candidates.filter((c: CoreInfo) => hostingKeyOf(c) === hosting);
      if (candidates.length === 0) {
        const known = allCores.some((c: CoreInfo) => hostingKeyOf(c) === hosting);
        throw errors.invalidParametersFormat(known
          ? 'No core of the requested hosting accepts new accounts (see auth.hostings).'
          : 'Unknown hosting (see auth.hostings).', { param: 'hosting', reason: known ? 'hosting-unavailable' : 'hosting-unknown' });
      }
    }
    if (candidates.length === 0) return this.coreId; // no hosting asked: fallback to self
    if (candidates.length === 1) return candidates[0].id;

    // Count users per core
    const allMappings = await this.#db.getAllUserCores();
    const counts: Record<string, number> = {};
    for (const core of candidates) {
      counts[core.id] = 0;
    }
    for (const mapping of allMappings) {
      if (mapping.coreId && counts[mapping.coreId] != null) {
        counts[mapping.coreId]++;
      }
    }
    // Return core with fewest users
    let minCore = candidates[0].id;
    let minCount = Infinity;
    for (const [id, count] of Object.entries(counts)) {
      if (count < minCount) {
        minCount = count;
        minCore = id;
      }
    }
    return minCore;
  }

  // ----------------  Registration  ----------------

  /**
   * Validate a registration request locally:
   * - Check invitation token
   * - Check reserved usernames
   * - Check username existence (platform-wide)
   * - Select a core (multi-core: may answer `{ redirect }`, nothing written)
   * - Consume the invitation token, claim the name→core row, then atomically
   *   reserve the other unique fields
   * Answers `{ redirect: <core URL> }` or `{ invitationClaimed }`.
   *
   * @param uniqueFields - e.g. { username: 'bob', email: 'bob@example.com' }
   * @param [hosting] - hosting key from the registration payload;
   *   when set, narrows `selectCoreForRegistration` to that hosting so
   *   aws-us-east-1 registrations land on the correct core even if
   *   another hosting has fewer users.
   */
  async validateRegistration (username: string, invitationToken: string, uniqueFields: Record<string, string>, hosting: string | null, options: { pinToSelf?: boolean } = {}) {
    // 1. Check invitation token (claimed atomically in step 6, once the
    //    registration is known to happen on this core)
    const invitationKey = await this.#checkInvitationToken(invitationToken);

    // 2. Check reserved usernames (platform names re-read first: another
    //    core may have started advertising one since this core booted)
    await this.refreshPlatformNames();
    if (this.#isUsernameReserved(username)) {
      throw errors.itemAlreadyExists('user', { username });
    }

    const usernameToken = this.hashFor(USERNAME_FIELD, username);

    // 3. Check username existence PLATFORM-WIDE (lazy require to avoid a
    //    circular dependency). On multi-core this consults the shared
    //    `user-core/` map so a name hosted on ANOTHER core is seen as taken;
    //    single-core reduces to the local index by construction.
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    if (await usersRepository.usernameExistsOnPlatform(username)) {
      // Gather other eventual uniqueness conflicts for a complete error
      const allConflicts: Record<string, string> = { username };
      for (const [field, value] of Object.entries(uniqueFields)) {
        if (field === 'username') continue;
        if ((await this.getUniqueValueOwners(field, this.hashFor(field, value))).length > 0) {
          allConflicts[field] = value;
        }
      }
      throw errors.itemAlreadyExists('user', allConflicts);
    }

    // 4. Select a core (honour requested hosting so e.g. aws-us-east-1
    //    registrations don't leak to aws-eu-central-1 just because the latter
    //    happens to have fewer users).
    // A registration another core forwarded here was already placed here.
    const selectedCoreId = options.pinToSelf === true ? this.coreId : await this.selectCoreForRegistration(hosting);

    // 5. If the selected core is not self, redirect WITHOUT writing anything:
    //    only the core that actually creates the user claims its `user-core/`
    //    row. An eager write here would make the name "exist" platform-wide
    //    (step 3) and reject the client's follow-up registration on the target
    //    core, permanently reserving a name with no user behind it.
    if (!this.isSingleCore && selectedCoreId !== this.coreId) {
      const redirect = await this.resolveCoreUrl(selectedCoreId);
      // Never this core's own URL, nor no URL, for another core.
      if (usableOtherCoreUrl(this, redirect) == null) {
        throw errors.apiUnavailable('The core selected for this registration cannot be reached from this core yet; retry shortly.');
      }
      return { redirect };
    }

    // 6. Consume the invitation token atomically: of concurrent registrations
    //    presenting the same token, only one goes on. Released below if this
    //    registration fails afterwards (and by the caller if creation fails).
    if (invitationKey != null) {
      const claimed = await this.#db.claimInvitationToken(invitationKey, this.#invitationConsumer(username), Date.now());
      if (!claimed) {
        throw errors.invalidOperation(ErrorMessages[ErrorIds.InvalidInvitationToken]);
      }
    }
    try {
      await this.#reserveForRegistration(username, usernameToken, uniqueFields, usersRepository);
    } catch (err) {
      if (invitationKey != null) await this.#releaseInvitationKey(invitationKey, username);
      throw err;
    }
    return { invitationClaimed: invitationKey != null };
  }

  /** Steps 7-8 of validateRegistration: claim the username, then the unique fields. */
  async #reserveForRegistration (username: string, usernameToken: string, uniqueFields: Record<string, string>,
    usersRepository: { usernameExists: (u: string) => Promise<boolean> }) {
    // 7. Claim the username for THIS core, BEFORE the slower per-field
    //    reservation loop (shrinking the check-then-act window to one Raft
    //    round). Multi-core uses the atomic claim so a concurrent registration
    //    of the same name on another core loses; single-core keeps the plain
    //    overwrite so recycling a previously-deleted name stays byte-identical.
    if (this.isSingleCore) {
      await this.#writingUserCore(usernameToken, () => this.#db.setUserCore(usernameToken, this.coreId));
    } else {
      const claimed = await this.#writingUserCore(usernameToken, () => this.#db.setUserCoreIfNotExists(usernameToken, this.coreId));
      if (!claimed) {
        throw errors.itemAlreadyExists('user', { username });
      }
    }

    // 8. Atomically reserve the OTHER unique fields (username handled above).
    const conflicts: Record<string, string> = {};
    const reservedHere: Array<[string, string]> = [];
    for (const [field, value] of Object.entries(uniqueFields)) {
      if (field === 'username') continue;
      if (value == null) continue;
      const valueToken = this.hashFor(field, value);
      // In cleartext mode, another spelling of the value (an email in another
      // case) held by another account is the same value: refused too.
      const success = !await this.#otherSpellingHeldByAnother(usernameToken, field, valueToken) &&
        await this.#db.setUserUniqueFieldIfNotExists(usernameToken, field, valueToken);
      if (success) {
        reservedHere.push([field, valueToken]);
      } else {
        conflicts[field] = value;
      }
    }
    if (Object.keys(conflicts).length > 0) {
      // Release the fields reserved EARLIER in this same call so a multi-field
      // registration that conflicts on a later field doesn't orphan an earlier
      // one (which would block that value for everyone until manual cleanup). We
      // own each of these (we just won the atomic claim), so a direct delete by
      // (field, valueToken) removes exactly our rows.
      for (const [field, valueToken] of reservedHere) {
        await this.#db.deleteUserUniqueField(field, valueToken);
      }
      // Release the username claim from step 7 so the name is free to retry.
      // Guard on the local index: never remove a row a concurrent
      // same-name winner already owns locally. insertOne has not run in this
      // call, so in the common single-registration case the guard passes and
      // the just-made claim is freed (matching the pre-reorder behaviour, where
      // a field conflict threw before any user-core write).
      if (!(await usersRepository.usernameExists(username))) {
        await this.#writingUserCore(usernameToken, () => this.#db.deleteUserCore(usernameToken));
      }
      throw errors.itemAlreadyExists('user', conflicts);
    }
  }

  /**
   * Check invitation token against PlatformDB.
   * - No tokens in PlatformDB AND null config → allow all (no check)
   * - Token exists and not consumed → valid
   * - Token missing or already consumed → invalid
   * Returns the storage key of a PlatformDB token (to be claimed), or null
   * when nothing is to be consumed (no check, or a static config token).
   */
  async #checkInvitationToken (invitationToken: string): Promise<string | null> {
    const resolved = await this.#resolveInvitationToken(invitationToken);
    if (!resolved.valid) {
      throw errors.invalidOperation(ErrorMessages[ErrorIds.InvalidInvitationToken]);
    }
    return resolved.key;
  }

  /** Non-throwing form of `#checkInvitationToken`. */
  async #resolveInvitationToken (invitationToken: string): Promise<{ valid: true; key: string | null } | { valid: false }> {
    const allTokens = await this.#db.getAllInvitationTokens();

    // No tokens in PlatformDB → check config fallback
    if (allTokens.length === 0) {
      const configTokens = this.#config.get('invitationTokens');
      // null/undefined config → allow all registrations
      if (configTokens == null) return { valid: true, key: null };
      // empty array → block all
      if (Array.isArray(configTokens) && configTokens.length === 0) return { valid: false };
      // check token against static config list
      if (!Array.isArray(configTokens) || !configTokens.includes(invitationToken)) return { valid: false };
      return { valid: true, key: null };
    }

    // PlatformDB has tokens: check against them (keyed by the token's hash).
    const key = this.#hashInvitationToken(invitationToken);
    const tokenInfo = await this.#db.getInvitationToken(key);
    if (tokenInfo == null || tokenInfo.consumedBy != null) return { valid: false };
    return { valid: true, key };
  }

  /**
   * Check an invitation token and consume it atomically for `username`, as a
   * registration does (used by the admin pre-registration). Answers:
   * - 'claimed': a PlatformDB token was consumed; give it back with
   *   `releaseInvitationToken` if the registration then fails,
   * - 'not-consumable': valid but nothing to consume (no check configured, or
   *   a static config token),
   * - 'invalid': unknown, or already consumed (also by a concurrent claim).
   */
  async claimInvitationToken (token: string, username: string): Promise<'claimed' | 'not-consumable' | 'invalid'> {
    const resolved = await this.#resolveInvitationToken(token);
    if (!resolved.valid) return 'invalid';
    if (resolved.key == null) return 'not-consumable';
    const claimed = await this.#db.claimInvitationToken(resolved.key, this.#invitationConsumer(username), Date.now());
    return claimed ? 'claimed' : 'invalid';
  }

  /** Best-effort release of a claim made for `username`; a failure leaves the token consumed. */
  async #releaseInvitationKey (key: string, username: string) {
    try {
      await this.#db.releaseInvitationToken(key, this.#invitationConsumer(username));
    } catch (err) {
      logger.warn('failed to release an invitation token after a failed registration', {
        username,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  /**
   * SHA-256 (hex) of an invitation token. PlatformDB is replicated to every
   * core (rqlite) and backed up, so the token must never be a usable key at
   * rest: cores store `invitation/<sha256(token)>` and the admin listing then
   * exposes only the description + creation info, never a live token.
   */
  #hashInvitationToken (token: string): string {
    return require('node:crypto').createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /**
   * Consume an invitation token (mark as used), atomically: false when it was
   * already consumed or is not a PlatformDB token (static config tokens are
   * never consumed).
   * @param username - the user who consumed it (stored as its username token)
   */
  async consumeInvitationToken (token: string, username: string): Promise<boolean> {
    return await this.#db.claimInvitationToken(this.#hashInvitationToken(token), this.#invitationConsumer(username), Date.now());
  }

  /**
   * Give back a token consumed by `username` during a registration that then
   * failed. Best-effort: never throws.
   */
  async releaseInvitationToken (token: string, username: string) {
    await this.#releaseInvitationKey(this.#hashInvitationToken(token), username);
  }

  /**
   * Check if invitation token is valid (for /access/invitationtoken/check).
   */
  async isInvitationTokenValid (token: string) {
    const allTokens = await this.#db.getAllInvitationTokens();

    // No tokens in PlatformDB → check config fallback
    if (allTokens.length === 0) {
      const configTokens = this.#config.get('invitationTokens');
      if (configTokens == null) return true; // allow all
      if (Array.isArray(configTokens) && configTokens.length === 0) return false;
      return Array.isArray(configTokens) && configTokens.includes(token);
    }

    const tokenInfo = await this.#db.getInvitationToken(this.#hashInvitationToken(token));
    return tokenInfo != null && tokenInfo.consumedBy == null;
  }

  /**
   * Get all invitation tokens (admin listing). The `id` is the storage key,
   * which is the token's SHA-256 (not a usable token), and the internal
   * `keyHashed` marker is stripped. `consumedBy` is in storage form: the
   * consuming account's username token in hashed mode (a plain username on a
   * row written before, until `bin/platform-pii-migrate.js` rewrites it).
   */
  async getAllInvitationTokens () {
    const entries = await this.#db.getAllInvitationTokens();
    return entries.map(({ keyHashed, ...rest }) => rest);
  }

  /**
   * Generate N new invitation tokens.
   * @param createdBy - admin username
   * @param [description]
   */
  async generateInvitationTokens (count: number, createdBy: string, description: string) {
    const crypto = require('node:crypto');
    const created: Array<{ id: string; createdAt: number; createdBy: string; description: string }> = [];
    for (let i = 0; i < count; i++) {
      // 128 bits of entropy: the row is keyed by the token's UNSALTED SHA-256, so
      // a low-entropy token could be recovered from a PlatformDB copy by offline
      // brute force (exactly the at-rest threat this hashing addresses). Legacy
      // and config-seeded (human-chosen) tokens remain offline-guessable at rest.
      const token = crypto.randomBytes(16).toString('hex');
      const info = {
        createdAt: Date.now(),
        createdBy: createdBy || 'admin',
        description: description || ''
      };
      // Store under the token's hash; return the raw token once, to the admin.
      await this.#db.createInvitationToken(this.#hashInvitationToken(token), { ...info, keyHashed: true });
      created.push({ id: token, ...info });
    }
    return created;
  }

  /**
   * Seed invitation tokens from config into PlatformDB on first boot.
   * Only seeds if PlatformDB has no tokens and config has a non-null list.
   */
  async #seedInvitationTokens () {
    const configTokens = this.#config.get('invitationTokens');
    if (configTokens == null || !Array.isArray(configTokens) || configTokens.length === 0) return;

    const existing = await this.#db.getAllInvitationTokens();
    if (existing.length > 0) return; // already seeded

    for (const token of configTokens) {
      await this.#db.createInvitationToken(this.#hashInvitationToken(token), {
        createdAt: Date.now(),
        createdBy: 'config-seed',
        description: 'Seeded from invitationTokens config',
        keyHashed: true
      });
    }
  }

  /**
   * One-time boot migration: re-key any legacy invitation token stored under its
   * raw value (`invitation/<token>`) to `invitation/<sha256(token)>`, so a
   * PlatformDB copy no longer holds usable tokens. Idempotent: rows already
   * written by a current core carry `keyHashed: true` and are skipped, so a
   * second boot re-hashes nothing (double-hashing would orphan them).
   */
  async #migrateInvitationTokensToHashedKeys () {
    const entries = await this.#db.getAllInvitationTokens();
    for (const entry of entries) {
      if (entry.keyHashed === true) continue; // already hashed
      const { id: rawToken, ...info } = entry;
      const hashedKey = this.#hashInvitationToken(rawToken);
      // Create only when the hashed row is absent: a sibling core may have
      // migrated this token already and a user then CONSUMED it, so an
      // unconditional upsert (or a crash-replay of this loop) could resurrect a
      // consumed token. Always drop the legacy raw-keyed row.
      if (await this.#db.getInvitationToken(hashedKey) == null) {
        await this.#db.createInvitationToken(hashedKey, { ...info, keyHashed: true });
      }
      await this.#db.deleteInvitationToken(rawToken);
    }
  }

  /**
   * Check if a NEW username is refused: a reserved name (see
   * `isUsernameInReservedList`), or a reserved shape: the shape of the
   * aliases this server mints (`r-` or `a-` + 8 letters or digits), whose name ->
   * core mapping an alias would claim, and a DNS label with hyphens in the
   * 3rd and 4th positions (`xn--` and the other `??--` prefixes, which
   * IDNA reserves: an `xn--` name displays as another, Unicode, name).
   * Applies to names being registered, renamed to or created, never to
   * accounts that exist.
   */
  #isUsernameReserved (username: string) {
    const lower = username.toLowerCase();
    if (ALIAS_SHAPE_RE.test(lower)) return true;
    if (IDNA_RESERVED_LABEL_RE.test(lower)) return true;
    return this.isUsernameInReservedList(lower);
  }

  /** Public reserved-username check (e.g. for the change-username flow). */
  isUsernameReserved (username: string): boolean {
    return this.#isUsernameReserved(username);
  }

  /**
   * Whether the name is reserved by the list: a name the platform routes
   * (see `isUsernameRoutingReserved`), or a word of the reserved words list.
   */
  isUsernameInReservedList (username: string): boolean {
    if (this.isUsernameRoutingReserved(username)) return true;
    const lower = username.toLowerCase();
    return reservedWords.has(lower) || INTERNAL_ACCOUNT_IDS.has(lower) || ACCOUNT_ROUTE_SEGMENTS.has(lower) || PRINTED_PLACEHOLDERS.has(lower);
  }

  /**
   * Whether the name is one the platform routes itself, so an account under
   * it would collide with the platform: starts with "pryv", a path segment
   * the core routes, or a name the embedded DNS answers itself (see
   * `isNameRoutedByPlatform`). The word list is a registration rule on top
   * of these.
   */
  isUsernameRoutingReserved (username: string): boolean {
    const lower = username.toLowerCase();
    if (/^pryv/.test(lower)) return true;
    if (ROUTE_SEGMENT_NAMES.has(lower)) return true;
    return this.isNameRoutedByPlatform(lower);
  }

  /**
   * Whether the embedded DNS answers the name itself, before its username
   * lookup: a service host (`reg`, `access`, `mfa`, `lsc`), a hosted-site
   * name of any core, a core id, a static entry or issuer label of any core,
   * or a runtime DNS record name (as of the last refreshPlatformNames()). A
   * request on `<name>.<domain>` never reaches an account, so the
   * username-rewriter skips it. The registration-only rules (`pryv*`, route
   * segments) are left out: an account that predates them keeps its host.
   */
  isNameRoutedByPlatform (name: string): boolean {
    const lower = name.toLowerCase();
    if (DNS_SERVICE_NAMES.has(lower)) return true;
    if (this.#platformDnsNames.has(lower)) return true;
    return this.#hostedSiteNames.has(lower);
  }

  // --- Observability config (optional APM) ---------------------------

  /**
   * Build the effective observability config by merging:
   *   1. Defaults + local YAML override (under `observability:` in config).
   *   2. Cluster-wide values from PlatformDB (under `observability/<key>`).
   *   3. Derived fields: `hostname` from the MACHINE (`os.hostname()`,
   *      never the URL layer, see `#deriveHostname`), `appName` fallback
   *      to `open-pryv.io (<dns.domain>)` when unset.
   *
   * Secrets (the backend auth headers) are at-rest-encrypted via `AtRestEncryption`
   * with an HKDF-derived key per setting. The source material is the
   * platform key root (`auth.keyRoot`, else `auth.adminAccessKey`), the
   * same on every core.
   *
   * Resolution rule: local `observability.enabled: false` ALWAYS wins
   * (emergency off-switch). Otherwise PlatformDB wins for `enabled`,
   * `provider`, `logLevel` and `appName`, and the local YAML wins for the
   * `otlp` endpoint, headers and flush interval.
   *
   * @returns {Promise<{
   *   enabled: boolean,
   *   provider: string,
   *   appName: string,
   *   logLevel: 'error' | 'warn' | 'info' | 'debug',
   *   hostname: string,
   *   otlp: { endpoint: string, headers: Record<string, string>, flushIntervalSeconds: number | null }
   * }>}
   */
  async getObservabilityConfig () {
    return (await this.getObservabilityResolution()).values;
  }

  /**
   * The resolved observability configuration (`values`, as
   * `getObservabilityConfig()` returns it) and, per value, which side decided
   * it (`origins`: `local` = the configuration files, `db` = a PlatformDB
   * row, `default` = neither). Read by the effective configuration document.
   */
  async getObservabilityResolution () {
    type Origin = 'local' | 'db' | 'default';
    // `observability` config section: operator YAML overrides.
    type ObservabilityYaml = {
      enabled?: boolean;
      provider?: string;
      logLevel?: string;
      appName?: string;
      otlp?: { endpoint?: string; headers?: Record<string, string>; flushIntervalSeconds?: number };
    };
    const localYaml = (this.#config.get('observability') || {}) as ObservabilityYaml;
    const dbRows = await this.#db.getAllObservabilityValues();
    const db: Record<string, string> = {};
    for (const { key, value } of dbRows) {
      db[key] = value;
    }

    // Effective enabled: local-false wins; else use DB; else YAML; else false.
    let enabled;
    if (localYaml.enabled === false) {
      enabled = false;
    } else if (db.enabled != null) {
      enabled = parseJsonBoolean(db.enabled);
    } else {
      enabled = !!localYaml.enabled;
    }

    const provider = db.provider != null
      ? parseJsonString(db.provider)
      : (localYaml.provider || '');

    const logLevelRaw = db['log-level'] != null
      ? parseJsonString(db['log-level'])
      : (localYaml.logLevel || 'error');
    const logLevel = ['error', 'warn', 'info', 'debug'].includes(logLevelRaw) ? logLevelRaw : 'error';

    // appName: DB > local YAML > derived from dns.domain.
    let appName = db['app-name'] != null ? parseJsonString(db['app-name']) : (localYaml.appName || '');
    if (!appName) {
      const domain = this.#config.get('dns:domain');
      appName = domain ? 'open-pryv.io (' + domain + ')' : 'open-pryv.io';
    }

    // Hostname: the machine's own, never anything from the URL layer.
    // See `#deriveHostname` for why that distinction is load-bearing.
    const hostname = this.#deriveHostname();

    // Telemetry destination. The endpoint is plain config; the headers
    // carry the backend's credential (an api-key, a bearer token, basic
    // auth, whatever that backend wants), so they are stored encrypted at
    // rest. Keeping auth as an opaque header map rather than a named
    // vendor key is what makes the destination interchangeable: any
    // OTLP-ingesting backend is reachable with a URL and its own header.
    // YAML wins over DB here (unlike provider, logLevel and appName).
    const endpoint = localYaml.otlp?.endpoint ||
      (db['otlp-endpoint'] != null ? parseJsonString(db['otlp-endpoint']) : '');
    // The stored headers apply when bound to the endpoint in effect here (or unbound, an earlier form).
    const storedHeaders = this.#storedHeadersState(db['otlp-headers'], endpoint);
    const headers = localYaml.otlp?.headers || storedHeaders.applied;
    // Reporting interval. This is a privacy control (it sets how finely
    // activity is observable), so it is part of the resolved posture
    // rather than a hard-coded constant; the emitter clamps it.
    const flushIntervalSeconds = localYaml.otlp?.flushIntervalSeconds ??
      (db['otlp-flush-interval'] != null ? Number(parseJsonString(db['otlp-flush-interval'])) : null);
    const otlp = { endpoint, headers, flushIntervalSeconds };

    const pick = (local: unknown, dbValue: unknown, dbFirst: boolean): Origin => {
      if (dbFirst && dbValue != null) return 'db';
      if (local != null && local !== '') return 'local';
      if (!dbFirst && dbValue != null) return 'db';
      return 'default';
    };
    const origins: Record<string, Origin> = {
      enabled: localYaml.enabled === false ? 'local' : pick(localYaml.enabled, db.enabled, true),
      provider: pick(localYaml.provider, db.provider, true),
      logLevel: pick(localYaml.logLevel, db['log-level'], true),
      appName: pick(localYaml.appName, db['app-name'], true),
      endpoint: pick(localYaml.otlp?.endpoint, db['otlp-endpoint'], false),
      headers: pick(localYaml.otlp?.headers, db['otlp-headers'], false),
      flushIntervalSeconds: pick(localYaml.otlp?.flushIntervalSeconds, db['otlp-flush-interval'], false)
    };

    return { values: { enabled, provider, appName, logLevel, hostname, otlp }, origins, storedHeaders: storedHeaders.view };
  }

  /** Whether "entered for another endpoint" was logged by this process (once). */
  #headersElsewhereWarned = false;
  /** Whether "failed to decrypt otlp-headers" was logged by this process (once). */
  #headersUnopenedWarned = false;

  #warnHeadersUnopened (): void {
    if (this.#headersUnopenedWarned) return;
    this.#headersUnopenedWarned = true;
    logger.warn('observability: failed to decrypt otlp-headers (another key root, or damaged): no stored header is sent');
  }

  /**
   * The stored OTLP headers row judged for this core: the headers it sends
   * (`applied`: none when the row was entered for another endpoint than
   * `endpoint`, the one in effect here, or does not open) and what a view
   * shows of it (never a name or a value).
   */
  #storedHeadersState (stored: string | undefined, endpoint: string): {
    applied: Record<string, string>;
    view: { set: boolean; count: number; fingerprint: string | null; bound: boolean; endpointMatches: boolean | null; opens: boolean };
  } {
    const none = { applied: {}, view: { set: false, count: 0, fingerprint: null, bound: false, endpointMatches: null, opens: true } };
    if (stored == null || stored === '') return none;
    // Under this core's root, or its previous one while a change of root is in progress.
    const found = openHeadersWithAny(headersKeys(this.#config), stored);
    if (found == null) {
      this.#warnHeadersUnopened();
      return { applied: {}, view: { ...none.view, set: true, opens: false } };
    }
    const { opened, key } = found;
    const count = Object.keys(opened.headers).length;
    const bound = opened.form === 'v2' && opened.endpoint !== null;
    const matches = headersApply(opened, endpoint);
    if (!matches && !this.#headersElsewhereWarned) {
      this.#headersElsewhereWarned = true;
      logger.warn('observability: the stored headers were entered for another endpoint: they are not sent (set them again for this endpoint)');
    }
    return {
      applied: matches ? opened.headers : {},
      view: { set: count > 0, count, fingerprint: count > 0 ? headersFingerprint(key, opened.headers) : null, bound, endpointMatches: bound ? matches : null, opens: true }
    };
  }

  /**
   * Stores the OTLP headers bound to `endpoint` (the stored endpoint, null:
   * unbound) in the bound form (otlpHeaders.ts, v2). An empty map removes them.
   */
  async setObservabilityHeaders (headers: Record<string, string>, endpoint: string | null): Promise<void> {
    if (Object.keys(headers).length === 0) {
      await this.#db.deleteObservabilityValue(OTLP_HEADERS_ROW);
      return;
    }
    const root = readKeyRoot(this.#config);
    if (root == null) throw new Error('observability: auth.keyRoot or auth.adminAccessKey is required to derive at-rest key');
    await this.#db.setObservabilityValue(OTLP_HEADERS_ROW, sealHeaders(headersKey(root.ikm), headers, endpoint));
  }

  /**
   * Write a single observability PlatformDB row. Encrypts known-secret
   * keys at rest automatically.
   *
   * Cores read these rows at their start: a change applies at the next
   * restart of each core.
   *
   * @param value - JSON-encodable (a secret key's value is stored as its string form).
   */
  async setObservabilityValue (key: string, value: unknown) {
    const serialised = SECRET_OBSERVABILITY_KEYS.has(key)
      ? await this.#encryptObservabilitySecret(key, value)
      : JSON.stringify(value);
    await this.#db.setObservabilityValue(key, serialised);
  }

  async deleteObservabilityValue (key: string) {
    await this.#db.deleteObservabilityValue(key);
  }

  /**
   * The OTLP headers stored in PlatformDB (decrypted), whatever this core's
   * configuration files set: what a header change starts from, so a local
   * value (which wins on this core only) is never copied into the store.
   */
  async getStoredObservabilityHeaders (): Promise<Record<string, string>> {
    const row = (await this.#db.getAllObservabilityValues()).find((r) => r.key === OTLP_HEADERS_ROW);
    if (row?.value == null || row.value === '') return {};
    const found = openHeadersWithAny(headersKeys(this.#config), row.value);
    if (found == null) this.#warnHeadersUnopened();
    return found?.opened.headers ?? {};
  }

  /**
   * Telemetry instance identity: the MACHINE's hostname, and nothing
   * derived from the API's URL scheme.
   *
   * ⚑ This must never be resolved from `core.url` / `dns.domain`. In
   * DNS-ful deployments user-facing hosts are `<username>.<domain>`, so
   * any hostname taken from the URL layer is one config change away from
   * carrying a username, and it would then be attached to EVERY metric and
   * every error report as a direct identifier. `os.hostname()` is set by
   * the OS or the container runtime and has no path to a user id.
   */
  #deriveHostname (): string {
    return require('os').hostname();
  }

  #getAtRestKey (purpose: string) {
    // The platform key root: auth.keyRoot, else auth.adminAccessKey.
    const root = readKeyRoot(this.#config);
    if (root == null) {
      throw new Error('observability: auth.keyRoot or auth.adminAccessKey is required to derive at-rest key');
    }
    return AtRestEncryption.deriveKey(Buffer.from(root.ikm, 'utf8'), purpose);
  }

  async #encryptObservabilitySecret (key: string, value: unknown) {
    const atRestKey = this.#getAtRestKey('observability-' + key);
    return AtRestEncryption.encrypt(Buffer.from(String(value), 'utf8'), atRestKey, 'observability:' + key);
  }
}

// The headers through `setObservabilityValue`: the unbound form of earlier releases (otlpHeaders.ts v1); `setObservabilityHeaders` writes the bound one.
const SECRET_OBSERVABILITY_KEYS = new Set(['otlp-headers']);

// Fingerprint of a platform secret for the config snapshot: an HMAC-SHA256
// keyed by `auth.filesReadTokenSecret` (a second secret, required and
// identical on every core, never logged) over a fixed label per secret and
// the secret, truncated. The same keys give the same value on every core; a
// reader of the log line cannot test candidate values against it without that
// second secret. The admin key's label and output are those of earlier releases.
const ADMIN_KEY_FINGERPRINT_LABEL = 'pryv.io admin access key fingerprint v2';
const RQLITE_AUTH_FINGERPRINT_LABEL = 'pryv.io rqlite credentials fingerprint v1';
const PEER_KEY_FINGERPRINT_LABEL = 'pryv.io core-to-core key fingerprint v1';
const KEY_ROOT_FINGERPRINT_LABEL = 'pryv.io key root fingerprint v1';
/**
 * Added to the snapshot line while `auth.keyRootPrevious` is set: during a
 * declared change of root the cores differ on `auth.keyRoot.fingerprint` by
 * construction (the ones switched carry the new root's), so that drift is
 * expected until every core runs the new root; `bin/keys.js change-root
 * status` tells which core runs which. Any other key that differs is drift.
 */
/**
 * Whether `auth.keyRootPrevious` is set and the platform row records it (a
 * change in progress; the master has read the row by then). After `finish`,
 * kept for the transfer links, it is not: a fingerprint difference is drift.
 */
function previousRootRecorded (config: { get: (key: string) => unknown }): boolean {
  try {
    return readKeyRootPreviousForPlatformRows(config) != null;
  } catch {
    return false;
  }
}

function keyRootChangeSnapshotNote (changing: boolean): string {
  return changing
    ? ' auth.keyRootPrevious is set and recorded by the platform (a change of the key root): auth.keyRoot.fingerprint differs from the cores still under the previous root until every core runs the new one (`node bin/keys.js change-root status`).'
    : '';
}
function secretFingerprint (label: string, secret: string, secondSecret: string): string {
  return crypto.createHmac('sha256', secondSecret).update(label + '\n' + secret).digest('hex').slice(0, 16);
}

// A user-core row names a core: refuse a value that is not a core id.
function assertCoreId (coreId: unknown): void {
  const problem = coreIdProblem(coreId);
  if (problem != null) throw errors.invalidParametersFormat(problem);
}

// Service URLs in this codebase carry a trailing slash by convention
// (matches serviceInfo.{register,api,access}). Centralizing here so naive
// `url + 'users'` concatenation in clients/tests can't produce
// `https://single.example.devusers`.
function withTrailingSlash (url: string | null | undefined): string {
  if (url == null || url === '') return '';
  return url.endsWith('/') ? url : url + '/';
}

function parseJsonBoolean (raw: string): boolean {
  try { return JSON.parse(raw) === true; } catch { return false; }
}

function parseJsonString (raw: string): string {
  try {
    const v = JSON.parse(raw);
    return typeof v === 'string' ? v : '';
  } catch {
    // Tolerate raw strings written without JSON quoting.
    return typeof raw === 'string' ? raw : '';
  }
}

const platform = new Platform();
export default platform;
export { platform, Platform, hostingKeyOf, DEFAULT_HOSTING };
export type { PlatformOperation, UniqueValueIndex };

// Local type aliases for shapes that aren't formally exported by an interface.
type PlatformOperation = {
  action: 'create' | 'update' | 'delete';
  isUnique: boolean;
  isActive?: boolean;
  key: string;
  value: string;
  previousValue?: string;
};
/** `Platform.getUniqueValueIndex`: the rows holding a value (storage form), as `getUniqueValueRows` answers them. */
type UniqueValueIndex = {
  rows (storedValue: string): Array<{ value: string, username: string }>;
};
