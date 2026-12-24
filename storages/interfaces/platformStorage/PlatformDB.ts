/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

export interface PlatformEntry {
  isUnique: boolean;
  field: string;
  username: string;
  value: string;
}

/** One ACME account: its key (encrypted at rest by the caller), its URL at the CA and its contact. */
export interface AcmeAccountEntry {
  accountKey: string;
  accountUrl: string;
  /** ACME contact; null when the account was registered without one */
  email: string | null;
}

/**
 * The stored ACME account row. The top-level fields are the account of the
 * releases that kept one account for every directory (kept as written, so
 * such a release still finds it); `directories` holds the account of each
 * ACME directory, keyed by the directory URL.
 */
export interface AcmeAccount extends AcmeAccountEntry {
  directories?: Record<string, AcmeAccountEntry>;
}

export interface TlsCertificate {
  certPem: string;
  chainPem: string;
  keyPem: string;
  issuedAt: number;
  expiresAt: number;
}

export interface TlsCertificateSummary {
  hostname: string;
  issuedAt: number;
  expiresAt: number;
}

export interface CoreInfo {
  id: string;
  ip?: string;
  ipv6?: string;
  cname?: string;
  hosting?: string;
  /**
   * Whether the core accepts new accounts: the bit every reader reads, set
   * from `availableFile` and `closed` (business/src/admin/coreAvailability.ts).
   */
  available?: boolean;
  /** `false` when the core's files say `core.available: false` (written by the core at each start): the floor. */
  availableFile?: false;
  /** An administrator closed the core to new accounts (`system.cores.setAvailability`): kept over the core's restarts. */
  closed?: { at: number; by: string };
  /**
   * The core's public base URL, written by `Platform.registerSelf()` only when
   * that core has an explicit `core.url` configured. Absent on a deployment
   * that lets the URL be derived from `core.id + dns.domain`, so a consumer
   * must never treat "no url here" as "unknown core": resolve through
   * `Platform.coreIdToUrl()` instead.
   */
  url?: string;
  /**
   * Hosted-site names this core serves (`hostedSites` keys), written by
   * `Platform.registerSelf()` only when the core has some. The embedded DNS
   * answers a site name with the cores that list it; every core reserves the
   * names as usernames.
   */
  sites?: string[];
  /**
   * The names this core's DNS answers itself (its `dns.staticEntries` keys and
   * its OAuth issuer label under `dns.domain`), lowercased, written by
   * `Platform.registerSelf()` only when there are some. Every core refuses
   * them as usernames and never reads them as an account's host.
   */
  dnsNames?: string[];
  /** The core's `dns.staticEntries` keys (lowercased), when it has some: an owner may move one to the platform store. */
  staticNames?: string[];
  /**
   * The release the core runs (its API version), written by
   * `Platform.registerSelf()`. A row without it is a core of an earlier
   * release, which drops the bare domain's DNS row and the MX / CAA records.
   */
  release?: string;
  /** True when the core runs the embedded DNS server (`dns.active`): its name enters the generated NS set. */
  dns?: boolean;
  /** True when the core's `dns.domain` differs from the platform's domain recorded by its first core. */
  domainMismatch?: boolean;
  /**
   * The fingerprints of the platform-wide secrets of the core's files, by key
   * (business/src/platformConfig/secretFingerprints.ts): equal on two cores
   * holding the same secret, the value never leaves the core.
   */
  secretFingerprints?: Record<string, string>;
  /** True when the core holds a `core.secretsKey` (it can seal its own secrets in the platform store). */
  secretsKey?: boolean;
  /**
   * The check of the core's `core.secretsKey` (8 hex characters, the `kc` of
   * every row it seals; never the key): two cores publishing the same one hold
   * the same key.
   */
  secretsKeyCheck?: string;
  /**
   * What the core's release reads that an earlier one does not, when another
   * core must know it before acting (e.g. `platform-signing-keys`: the
   * OpenID Connect signing keys of the platform store).
   */
  features?: string[];
  /** End of validity (epoch ms) of the core's node certificate (Raft TLS), written by the core. */
  nodeCertNotAfter?: number;
  /** True when the core holds the cluster CA its rqlited trusts: the other cores renew their node certificates there. */
  caHolder?: true;
  /** With `caHolder`: the core's URL for the renewals (`core.url` or `dnsLess.publicUrl`). */
  caUrl?: string;
  [key: string]: unknown;
}

export interface UserCoreMapping {
  username: string;
  coreId: string;
}

export interface DnsRecord {
  txt?: string[];
  cname?: string;
  a?: string;
  aaaa?: string;
  [key: string]: unknown;
}

export interface DnsRecordEntry {
  subdomain: string;
  records: DnsRecord;
}

export interface MailTemplateEntry {
  type: string;
  lang: string;
  part: string;
  pug: string;
}

export interface ObservabilityEntry { key: string; value: string }

export interface AccessStateEntry { value: unknown; expiresAt: number }

export interface ExpiredAccessStateEntry { key: string; value: unknown }

/**
 * How a single-row read may be answered on a store replicated between cores.
 * Absent: the store's default (as of the leader). `'local'`: from this node's
 * own copy when it is fresh enough (see the engine), found or not. `'localHit'`:
 * the same, but a row not found locally is confirmed by a default read (rows a
 * core reads right after writing them). An engine with one copy ignores it.
 * Never for a read whose result is written back. Only the engine itself takes
 * it: the `Platform` wrapper's `getPlatformKv` does not forward it, so a caller
 * holding the wrapper gets default reads.
 */
export type PlatformReadMode = 'local' | 'localHit';

export interface InvitationTokenInfo {
  createdAt: number;
  createdBy: string;
  description: string;
  consumedAt?: number;
  consumedBy?: string;
  // True when the row's KEY is the SHA-256 of the token rather than the token
  // itself. Set on every token written by a current core; used by the boot
  // migration to tell already-hashed rows from legacy raw-keyed ones. Not part
  // of the public listing (Platform.getAllInvitationTokens strips it).
  keyHashed?: boolean;
}

export interface InvitationTokenEntry extends InvitationTokenInfo {
  id: string;
}

/**
 * Result of `checkStoreIntegrity()`, read on THIS node's copy of the platform data.
 * A corrupted primary-key index raises no error by itself: upserts then
 * duplicate keys and lookups miss rows, so the duplicate scan reads the table
 * without that index.
 */
export interface PlatformIntegrityReport {
  ok: boolean;
  /** Engine structural check messages (`['ok']` when clean); null when the engine has none. */
  structural: string[] | null;
  /** Keys found more than once by a scan that bypasses the primary-key index. */
  duplicateKeys: Array<{ key: string; count: number }>;
}

export interface PlatformDB {
  /**
   * Creates what the engine needs. `opts.mayNotAnswer` (a process that may
   * start while the platform store does not answer, see `storages.init`): an
   * engine that can tell answers false instead of throwing when the store
   * gave no answer within `opts.waitMs`.
   */
  init (opts?: { mayNotAnswer?: boolean; waitMs?: number }): Promise<boolean | void>;

  // --- Unique / indexed user fields --------------------------------
  setUserUniqueField (username: string, field: string, value: string): Promise<void>;
  setUserUniqueFieldIfNotExists (username: string, field: string, value: string): Promise<boolean>;
  deleteUserUniqueField (field: string, value: string): Promise<void>;
  setUserIndexedField (username: string, field: string, value: string): Promise<void>;
  deleteUserIndexedField (username: string, field: string): Promise<void>;
  getUserIndexedField (username: string, field: string): Promise<string | null>;
  getUsersUniqueField (field: string, value: string): Promise<string | null>;
  /**
   * The rows of the unique `field` whose value, trimmed, matches `value` in
   * any case (`anyCaseLikePattern`): every row that holds `value` up to case
   * and surrounding spaces, and possibly others (a character outside ASCII
   * matches any one character). `value` is each row's value as stored,
   * `username` its owner. The caller compares the values.
   */
  getUsersUniqueFieldAnyCase (field: string, value: string): Promise<Array<{ value: string, username: string }>>;
  /** The rows whose key starts with `prefix`: exact and case-sensitive (`_`
   *  and `%` are plain characters), as every prefix scan of the platform
   *  engines. `prefix` must be non-empty (an empty one throws). */
  getAllWithPrefix (prefix: string): Promise<PlatformEntry[]>;
  /** The unique and indexed field rows owned by `username` (storage form), read without listing the others. */
  getAllForUser (username: string): Promise<PlatformEntry[]>;
  deleteAll (): Promise<void>;
  close (): Promise<void>;
  isClosed (): boolean;

  // --- Migration methods ------------------------------------------
  exportAll (): Promise<PlatformEntry[]>;
  importAll (data: PlatformEntry[]): Promise<void>;
  clearAll (): Promise<void>;

  // --- User-to-core mapping (multi-core) --------------------------
  setUserCore (username: string, coreId: string): Promise<void>;
  /**
   * ATOMIC claim-or-confirm: install `coreId` for `username` ONLY when no row
   * holds the key, in one linearized operation. Returns true when the surviving
   * row points at THIS `coreId` (this call won the claim, OR a pre-existing row
   * already pointed here: idempotent for retries and self-pointing rows),
   * false only when the key is held by a DIFFERENT core. Concurrent claimants
   * on different cores: exactly ONE gets true. Use this (not getUserCore +
   * setUserCore, which races, nor plain setUserCore, which overwrites) to
   * reserve a username against other cores during registration/rename.
   * Legitimate re-assignment (admin move, migration, restore) keeps using
   * setUserCore.
   */
  setUserCoreIfNotExists (username: string, coreId: string): Promise<boolean>;
  /**
   * `purpose: 'routing'`: the read only routes a request (the cached routing
   * lookup), so an engine may use a cheaper read that is still up to date
   * (rqlite: `linearizable` instead of `strong`).
   */
  getUserCore (username: string, purpose?: 'routing'): Promise<string | null>;
  deleteUserCore (username: string): Promise<void>;
  getAllUserCores (): Promise<UserCoreMapping[]>;

  // --- Rows whose value is a core id (generic) --------------------
  // The `user-core/` claim-or-confirm semantics for any row family that maps
  // a token to the core holding it (e.g. `ext-id/`). The stored key is
  // `prefix + key`; `prefix` follows the platform KV prefix rules (no SQL
  // LIKE wildcards). The value is opaque, compared by equality: usually a core
  // id, any string works (the external-id namespace rows use a serialised row
  // to make their creation atomic).
  /**
   * ATOMIC claim-or-confirm: install `coreId` under `prefix + key` ONLY when
   * no row holds the key. Returns true when the surviving row points at THIS
   * `coreId` (claimed now, or already ours), false when another core holds
   * it. Concurrent claimants on different cores: exactly ONE gets true. Two
   * claimants on the SAME core both get true: the caller must settle which
   * one owns the row with its own (local) uniqueness check.
   */
  claimCoreRow (prefix: string, key: string, coreId: string): Promise<boolean>;
  getCoreRow (prefix: string, key: string): Promise<string | null>;
  /** Delete the row only when it points at `coreId`; true when a row was deleted. */
  deleteCoreRowIfValue (prefix: string, key: string, coreId: string): Promise<boolean>;
  /** Every row under `prefix`, `key` without the prefix (full scan: tools only). */
  getAllCoreRows (prefix: string): Promise<Array<{ key: string, coreId: string }>>;
  /**
   * Point every row under `prefix` that names `fromCoreId` at `toCoreId`, in
   * ONE statement (a core rename; no row is ever absent meanwhile). Returns
   * the number of rows moved.
   */
  moveCoreRows (prefix: string, fromCoreId: string, toCoreId: string): Promise<number>;

  // --- Core registration (multi-core) -----------------------------
  setCoreInfo (coreId: string, info: CoreInfo): Promise<void>;
  getCoreInfo (coreId: string): Promise<CoreInfo | null>;
  getAllCoreInfos (): Promise<CoreInfo[]>;
  /**
   * Optional (feature-detected): remove the core-info row of `coreId`, a
   * no-op when there is none. Used to undo the pre-registration of a core
   * that never joined (`bin/bootstrap.js revoke-token --ip`, the `new-core`
   * rollback).
   */
  deleteCoreInfo? (coreId: string): Promise<void>;

  // --- DNS records ------------------------------------------------
  setDnsRecord (subdomain: string, records: DnsRecord): Promise<void>;
  getDnsRecord (subdomain: string): Promise<DnsRecord | null>;
  getAllDnsRecords (): Promise<DnsRecordEntry[]>;
  deleteDnsRecord (subdomain: string): Promise<void>;

  // --- ACME account + TLS certs -----------------------------------
  setAcmeAccount (account: AcmeAccount): Promise<void>;
  getAcmeAccount (): Promise<AcmeAccount | null>;
  setCertificate (hostname: string, cert: TlsCertificate): Promise<void>;
  getCertificate (hostname: string): Promise<TlsCertificate | null>;
  listCertificates (): Promise<TlsCertificateSummary[]>;
  deleteCertificate (hostname: string): Promise<void>;

  // --- Observability config ---------------------------------------
  setObservabilityValue (key: string, value: string): Promise<void>;
  getObservabilityValue (key: string): Promise<string | null>;
  getAllObservabilityValues (): Promise<ObservabilityEntry[]>;
  deleteObservabilityValue (key: string): Promise<void>;

  // --- Mail templates ---------------------------------------------
  setMailTemplate (type: string, lang: string, part: string, pug: string): Promise<void>;
  getMailTemplate (type: string, lang: string, part: string): Promise<string | null>;
  getAllMailTemplates (): Promise<MailTemplateEntry[]>;
  deleteMailTemplate (type: string, lang: string, part?: string): Promise<void>;

  // --- Access-request state (cluster-wide ephemeral) --------------
  setAccessState (key: string, value: unknown, expiresAt: number): Promise<void>;
  /**
   * ATOMIC set-if-absent: install the value ONLY when no live entry
   * holds the key, in one linearized operation. Returns true when this
   * call installed the value (key absent, or held only an expired
   * entry: expired rows count as absent and are replaced), false when
   * a live entry exists (left untouched). Concurrent callers of the
   * same key: exactly ONE gets true. Use this (not getAccessState +
   * setAccessState, which races) for first-writer-wins state such as
   * single-use nonce/replay markers.
   */
  setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean>;
  getAccessState (key: string, read?: PlatformReadMode): Promise<AccessStateEntry | null>;
  deleteAccessState (key: string): Promise<void>;
  /**
   * ATOMIC, for a lock whose entry holds its holder's id (a string `value`):
   * delete the entry, or move its end, ONLY while it holds `value`. True when
   * this call changed the entry; another holder's is never touched.
   */
  deleteAccessStateIfValue (key: string, value: string): Promise<boolean>;
  extendAccessStateIfValue (key: string, value: string, expiresAt: number): Promise<boolean>;
  /**
   * ATOMIC get-and-delete: return the entry AND delete it in one
   * linearized operation, or null if absent/expired. The single-use
   * primitive: concurrent consumers of the same key, exactly ONE gets
   * the entry, all others get null. Use this (not getAccessState +
   * deleteAccessState, which races) for single-use tokens.
   */
  consumeAccessState (key: string): Promise<AccessStateEntry | null>;
  sweepExpiredAccessStates (now?: number): Promise<{ removed: number }>;
  /**
   * Platform-wide windowed counter (e.g. a send budget shared by all cores):
   * count one under `key` unless `max` was reached in the current window, in
   * one linearized statement (of N concurrent bumps at max-1, exactly one
   * counts). A window opens at the first count and lasts `windowMs`. Answers
   * null when counted, else the time (ms) the window ends.
   */
  bumpWindowedCounter (key: string, max: number, windowMs: number, now: number): Promise<number | null>;
  /** Give back one count of {@link bumpWindowedCounter} (never below 0). */
  releaseWindowedCounter (key: string): Promise<void>;
  /** Delete the counters whose window ended. */
  sweepExpiredWindowedCounters (now?: number): Promise<{ removed: number }>;
  /**
   * Non-destructive listing of the EXPIRED access-state entries whose
   * (caller-facing) key starts with `prefix`. Returns each match's key and
   * parsed value, for callers that must act on an expired entry (e.g. revoke
   * a resource its payload points at) BEFORE the sweep removes it. Does NOT
   * delete anything; the sweep still owns removal. Malformed payloads are
   * skipped (the sweep drops them). The `prefix` must not contain SQL LIKE
   * wildcards.
   */
  listExpiredAccessStates (prefix: string, now?: number): Promise<ExpiredAccessStateEntry[]>;

  // --- Generic cluster-wide key-value (indefinite, no TTL) --------
  // For features that need string-keyed indefinite storage (no expiry,
  // no lazy-expire). For TTL'd ephemeral state, use setAccessState
  // above. Callers own their key-prefix conventions (e.g.
  // `oauth-client/<id>`); the engine treats keys as opaque strings.
  setPlatformKv (key: string, value: string): Promise<void>;
  /**
   * ATOMIC insert-if-absent: write the value ONLY when no row holds the key,
   * in one linearized statement. True when this call wrote it, false when a
   * row already existed (left untouched). Concurrent callers of the same key:
   * exactly ONE gets true. For first-writer-wins indefinite state.
   */
  setPlatformKvIfAbsent (key: string, value: string): Promise<boolean>;
  /**
   * ATOMIC compare-and-set: replace the row's value by `next` (or delete the
   * row when `next` is null) ONLY when it currently holds exactly `expected`,
   * in one linearized statement. True when this call changed the row.
   * Concurrent callers expecting the same value: exactly ONE gets true. For
   * read-modify-write updates of indefinite state (retry on false).
   */
  replacePlatformKvIfValue (key: string, expected: string, next: string | null): Promise<boolean>;
  getPlatformKv (key: string, read?: PlatformReadMode): Promise<string | null>;
  deletePlatformKv (key: string): Promise<void>;
  listPlatformKvKeys (prefix: string): Promise<string[]>;
  /** Keys AND values under a prefix, in one read (same prefix rules as listPlatformKvKeys). */
  listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>>;
  /**
   * Every stored row of every family (typed ones included), keys and values
   * exactly as stored: what `setPlatformKv` writes back unchanged. Full scan:
   * tools only (engine migration).
   */
  listAllPlatformKvEntries (): Promise<Array<{ key: string, value: string }>>;

  // --- Invitation tokens ------------------------------------------
  createInvitationToken (token: string, info: InvitationTokenInfo): Promise<void>;
  getInvitationToken (token: string): Promise<InvitationTokenInfo | null>;
  getAllInvitationTokens (): Promise<InvitationTokenEntry[]>;
  updateInvitationToken (token: string, info: InvitationTokenInfo): Promise<void>;
  deleteInvitationToken (token: string): Promise<void>;
  /** Atomically mark an unconsumed token consumed; false when it already was (or is missing). */
  claimInvitationToken (token: string, consumedBy: string, consumedAt: number): Promise<boolean>;
  /** Clear a claim made by `consumedBy` (no-op when someone else holds it). */
  releaseInvitationToken (token: string, consumedBy: string): Promise<void>;
  /** Set `consumedBy` to `to` on every invitation consumed by `from` (account renamed or deleted). */
  reassignInvitationConsumer (from: string, to: string): Promise<void>;

  // Integrity (read-only)
  checkStoreIntegrity (): Promise<PlatformIntegrityReport>;
}

/**
 * PlatformDB prototype object: its own methods are the required ones.
 * The engines (rqlite, postgresql) implement them as classes, checked by
 * `validatePlatformDB` at boot.
 */
const PlatformDB: PlatformDB = {
  async init () { throw new Error('Not implemented'); },

  async setUserUniqueField (username: string, field: string, value: string): Promise<void> { throw new Error('Not implemented'); },

  async setUserUniqueFieldIfNotExists (username: string, field: string, value: string): Promise<boolean> { throw new Error('Not implemented'); },

  async deleteUserUniqueField (field: string, value: string): Promise<void> { throw new Error('Not implemented'); },

  async setUserIndexedField (username: string, field: string, value: string): Promise<void> { throw new Error('Not implemented'); },

  async deleteUserIndexedField (username: string, field: string): Promise<void> { throw new Error('Not implemented'); },

  async getUserIndexedField (username: string, field: string): Promise<string | null> { throw new Error('Not implemented'); },

  async getUsersUniqueField (field: string, value: string): Promise<string | null> { throw new Error('Not implemented'); },
  async getUsersUniqueFieldAnyCase (field: string, value: string): Promise<Array<{ value: string, username: string }>> { throw new Error('Not implemented'); },

  async getAllWithPrefix (prefix: string): Promise<PlatformEntry[]> { throw new Error('Not implemented'); },

  async getAllForUser (username: string): Promise<PlatformEntry[]> { throw new Error('Not implemented'); },

  async deleteAll (): Promise<void> { throw new Error('Not implemented'); },

  async close (): Promise<void> { throw new Error('Not implemented'); },

  isClosed (): boolean { throw new Error('Not implemented'); },

  // --- Migration methods --- //

  async exportAll (): Promise<PlatformEntry[]> { throw new Error('Not implemented'); },

  async importAll (data: PlatformEntry[]): Promise<void> { throw new Error('Not implemented'); },

  async clearAll (): Promise<void> { throw new Error('Not implemented'); },

  // --- User-to-core mapping (multi-core) --- //

  async setUserCore (username: string, coreId: string): Promise<void> { throw new Error('Not implemented'); },

  async setUserCoreIfNotExists (username: string, coreId: string): Promise<boolean> { throw new Error('Not implemented'); },

  async getUserCore (username: string, purpose?: 'routing'): Promise<string | null> { throw new Error('Not implemented'); },

  async deleteUserCore (username: string): Promise<void> { throw new Error('Not implemented'); },

  async getAllUserCores (): Promise<UserCoreMapping[]> { throw new Error('Not implemented'); },

  // --- Rows whose value is a core id --- //

  async claimCoreRow (prefix: string, key: string, coreId: string): Promise<boolean> { throw new Error('Not implemented'); },

  async getCoreRow (prefix: string, key: string): Promise<string | null> { throw new Error('Not implemented'); },

  async deleteCoreRowIfValue (prefix: string, key: string, coreId: string): Promise<boolean> { throw new Error('Not implemented'); },

  async getAllCoreRows (prefix: string): Promise<Array<{ key: string, coreId: string }>> { throw new Error('Not implemented'); },

  async moveCoreRows (prefix: string, fromCoreId: string, toCoreId: string): Promise<number> { throw new Error('Not implemented'); },

  // --- Core registration (multi-core) --- //

  async setCoreInfo (coreId: string, info: CoreInfo): Promise<void> { throw new Error('Not implemented'); },

  async getCoreInfo (coreId: string): Promise<CoreInfo | null> { throw new Error('Not implemented'); },

  async getAllCoreInfos (): Promise<CoreInfo[]> { throw new Error('Not implemented'); },

  // --- DNS records --- //

  async setDnsRecord (subdomain: string, records: DnsRecord): Promise<void> { throw new Error('Not implemented'); },

  async getDnsRecord (subdomain: string): Promise<DnsRecord | null> { throw new Error('Not implemented'); },

  async getAllDnsRecords (): Promise<DnsRecordEntry[]> { throw new Error('Not implemented'); },

  async deleteDnsRecord (subdomain: string): Promise<void> { throw new Error('Not implemented'); },

  // --- ACME account + TLS certs --- //

  async setAcmeAccount (account: AcmeAccount): Promise<void> { throw new Error('Not implemented'); },

  async getAcmeAccount (): Promise<AcmeAccount | null> { throw new Error('Not implemented'); },

  async setCertificate (hostname: string, cert: TlsCertificate): Promise<void> { throw new Error('Not implemented'); },

  async getCertificate (hostname: string): Promise<TlsCertificate | null> { throw new Error('Not implemented'); },

  async listCertificates (): Promise<TlsCertificateSummary[]> { throw new Error('Not implemented'); },

  async deleteCertificate (hostname: string): Promise<void> { throw new Error('Not implemented'); },

  // --- Observability config --- //

  async setObservabilityValue (key: string, value: string): Promise<void> { throw new Error('Not implemented'); },

  async getObservabilityValue (key: string): Promise<string | null> { throw new Error('Not implemented'); },

  async getAllObservabilityValues (): Promise<ObservabilityEntry[]> { throw new Error('Not implemented'); },

  async deleteObservabilityValue (key: string): Promise<void> { throw new Error('Not implemented'); },

  // --- Mail templates --- //

  async setMailTemplate (type: string, lang: string, part: string, pug: string): Promise<void> { throw new Error('Not implemented'); },

  async getMailTemplate (type: string, lang: string, part: string): Promise<string | null> { throw new Error('Not implemented'); },

  async getAllMailTemplates (): Promise<MailTemplateEntry[]> { throw new Error('Not implemented'); },

  async deleteMailTemplate (type: string, lang: string, part?: string): Promise<void> { throw new Error('Not implemented'); },

  // --- Access-request state --- //

  async setAccessState (key: string, value: unknown, expiresAt: number): Promise<void> { throw new Error('Not implemented'); },

  async setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean> { throw new Error('Not implemented'); },

  async getAccessState (key: string, read?: PlatformReadMode): Promise<AccessStateEntry | null> { throw new Error('Not implemented'); },

  async deleteAccessState (key: string): Promise<void> { throw new Error('Not implemented'); },

  async deleteAccessStateIfValue (key: string, value: string): Promise<boolean> { throw new Error('Not implemented'); },

  async extendAccessStateIfValue (key: string, value: string, expiresAt: number): Promise<boolean> { throw new Error('Not implemented'); },

  async consumeAccessState (key: string): Promise<AccessStateEntry | null> { throw new Error('Not implemented'); },

  async sweepExpiredAccessStates (now?: number): Promise<{ removed: number }> { throw new Error('Not implemented'); },

  async bumpWindowedCounter (key: string, max: number, windowMs: number, now: number): Promise<number | null> { throw new Error('Not implemented'); },

  async releaseWindowedCounter (key: string): Promise<void> { throw new Error('Not implemented'); },

  async sweepExpiredWindowedCounters (now?: number): Promise<{ removed: number }> { throw new Error('Not implemented'); },

  async listExpiredAccessStates (prefix: string, now?: number): Promise<ExpiredAccessStateEntry[]> { throw new Error('Not implemented'); },

  // --- Generic cluster-wide key-value --- //

  async setPlatformKv (key: string, value: string): Promise<void> { throw new Error('Not implemented'); },

  async setPlatformKvIfAbsent (key: string, value: string): Promise<boolean> { throw new Error('Not implemented'); },

  async replacePlatformKvIfValue (key: string, expected: string, next: string | null): Promise<boolean> { throw new Error('Not implemented'); },

  async getPlatformKv (key: string, read?: PlatformReadMode): Promise<string | null> { throw new Error('Not implemented'); },

  async deletePlatformKv (key: string): Promise<void> { throw new Error('Not implemented'); },

  async listPlatformKvKeys (prefix: string): Promise<string[]> { throw new Error('Not implemented'); },

  async listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>> { throw new Error('Not implemented'); },

  async listAllPlatformKvEntries (): Promise<Array<{ key: string, value: string }>> { throw new Error('Not implemented'); },

  // --- Invitation tokens --- //

  async createInvitationToken (token: string, info: InvitationTokenInfo): Promise<void> { throw new Error('Not implemented'); },

  async getInvitationToken (token: string): Promise<InvitationTokenInfo | null> { throw new Error('Not implemented'); },

  async getAllInvitationTokens (): Promise<InvitationTokenEntry[]> { throw new Error('Not implemented'); },

  async updateInvitationToken (token: string, info: InvitationTokenInfo): Promise<void> { throw new Error('Not implemented'); },

  async deleteInvitationToken (token: string): Promise<void> { throw new Error('Not implemented'); },

  async claimInvitationToken (token: string, consumedBy: string, consumedAt: number): Promise<boolean> { throw new Error('Not implemented'); },

  async releaseInvitationToken (token: string, consumedBy: string): Promise<void> { throw new Error('Not implemented'); },

  async reassignInvitationConsumer (from: string, to: string): Promise<void> { throw new Error('Not implemented'); },

  async checkStoreIntegrity (): Promise<PlatformIntegrityReport> { throw new Error('Not implemented'); }
};

// Limit tampering on existing properties
for (const propName of Object.getOwnPropertyNames(PlatformDB)) {
  Object.defineProperty(PlatformDB, propName, { configurable: false });
}

const REQUIRED_METHODS: string[] = Object.getOwnPropertyNames(PlatformDB);

function validatePlatformDB (instance: unknown): PlatformDB {
  const inst = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof inst[method] !== 'function') {
      throw new Error(`PlatformDB implementation missing method: ${method}`);
    }
  }
  return inst as unknown as PlatformDB;
}

const MAX_LISTED = 10;

/**
 * Human-readable lines for a `checkStoreIntegrity()` report (CLI + boot log).
 * Lists at most MAX_LISTED structural messages and duplicated keys.
 */
function describePlatformIntegrity (report: PlatformIntegrityReport): string[] {
  if (report.ok) {
    return [report.structural == null
      ? 'OK (no duplicate keys; this engine has no structural check)'
      : 'OK (structure and keys)'];
  }
  const lines = ['FAILED'];
  if (report.structural != null && !(report.structural.length === 1 && report.structural[0] === 'ok')) {
    lines.push(`structural check: ${report.structural.length} message(s)`);
    for (const msg of report.structural.slice(0, MAX_LISTED)) lines.push(`  ${msg}`);
  }
  if (report.duplicateKeys.length > 0) {
    lines.push(`${report.duplicateKeys.length} key(s) stored more than once (corrupted primary-key index):`);
    for (const d of report.duplicateKeys.slice(0, MAX_LISTED)) lines.push(`  ${d.key} (x${d.count})`);
  }
  lines.push('Repair: rebuild the table from its distinct rows on this node (see INSTALL.md, "Platform DB integrity").');
  return lines;
}

export { PlatformDB, validatePlatformDB, describePlatformIntegrity };
