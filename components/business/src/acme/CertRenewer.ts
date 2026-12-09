/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * CertRenewer: orchestrates ACME issuance + at-rest encryption + PlatformDB
 * persistence.
 *
 * Glue layer on top of:
 *   - AcmeClient (HTTP to Let's Encrypt)
 *   - AtRestEncryption (encrypts private-key material before it touches
 *     the rqlite-replicated keyValue table)
 *   - PlatformDB.{setAcmeAccount, getAcmeAccount, setCertificate,
 *     getCertificate}
 *
 * Scheduling (renew check loop, renew-before-N-days logic) is intentionally
 * NOT in this class: AcmeOrchestrator does it. This class exposes the
 * primitive operations; the caller decides when to run them.
 */

const AtRestEncryption = require('./AtRestEncryption.ts');
const AcmeClient = require('./AcmeClient.ts');

const AT_REST_PURPOSE = 'pryv-at-rest-tls-v1';

type AccountEntry = { accountKey: string; accountUrl: string; email: string | null };
/** The stored row: the top-level account of earlier releases, and the account of each directory. */
type AccountRow = AccountEntry & { directories?: Record<string, AccountEntry> };
type PlatformDB = {
  getAcmeAccount (): Promise<AccountRow | null>;
  setAcmeAccount (acc: AccountRow): Promise<unknown>;
  getCertificate (hostname: string): Promise<{ certPem: string; chainPem?: string; keyPem: string; issuedAt: number; expiresAt: number } | null>;
  setCertificate (hostname: string, cert: { certPem: string; chainPem?: string; keyPem: string; issuedAt: number; expiresAt: number }): Promise<unknown>;
  listCertificates? (): Promise<unknown[]>;
  getDnsRecord (name: string): Promise<{ txt?: string[]; [k: string]: unknown } | null>;
  setDnsRecord (name: string, record: Record<string, unknown>): Promise<unknown>;
  deleteDnsRecord (name: string): Promise<unknown>;
};
type DnsServerLike = { refreshFromPlatform?: () => Promise<unknown> };
type DnsWriter = { create (name: string, value: string): Promise<unknown>; remove (name: string, value: string): Promise<unknown> };
type AcmeAuthz = { identifier: { value: string } };
type AcmeChallenge = { type: string; token: string; [k: string]: unknown };

/** The rows the ACME account key and a TLS key are bound to (authenticated with their envelope). */
const ACCOUNT_CONTEXT = 'acme-account';
const directoryContext = (directoryUrl: string): string => ACCOUNT_CONTEXT + ':' + directoryUrl;
const certContext = (hostname: string): string => 'tls-cert:' + hostname;

function originOf (url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

/**
 * The ACME directory the top-level account of a row written by an earlier
 * release (one account for every directory, its directory not recorded) was
 * created on, judged from the account URL, which a CA serves from the origin
 * of its directory (Let's Encrypt, Pebble): the directory in use when the
 * origins match, else the Let's Encrypt directory of that origin. When the
 * origin says nothing, the account is taken as the production directory's,
 * unless the staging directory is in use (null: not attributed, the staging
 * directory gets an account of its own).
 */
function legacyAccountDirectory (accountUrl: string, directoryUrl: string): string | null {
  const account = originOf(accountUrl);
  if (account != null) {
    if (account === originOf(directoryUrl)) return directoryUrl;
    if (account === originOf(AcmeClient.DIRECTORY_PRODUCTION)) return AcmeClient.DIRECTORY_PRODUCTION;
    if (account === originOf(AcmeClient.DIRECTORY_STAGING)) return AcmeClient.DIRECTORY_STAGING;
  }
  return directoryUrl === AcmeClient.DIRECTORY_STAGING ? null : AcmeClient.DIRECTORY_PRODUCTION;
}

class CertRenewer {
  #platformDB: PlatformDB;
  /** The configured key: decrypts the envelopes written before the purpose-derived key (version 1). */
  #atRestKey: Buffer;
  /** The key of the version-2 envelopes: derived from the configured one for this purpose. */
  #derivedKey: Buffer;
  /** The envelope version written (1: configured key, no context; 2: derived key, bound to its row). */
  #envelopeVersion: number;
  #email: string | null;
  #directoryUrl: string;
  #acmeLib: unknown;
  #log: (msg: string) => void;

  /**
   * @param opts.platformDB   - needs setAcmeAccount/getAcmeAccount/setCertificate/getCertificate
   * @param opts.atRestKey    - 32-byte symmetric key for encrypting private-key material (throws otherwise)
   * @param [opts.email]      - ACME account contact; optional (none when absent)
   * @param [opts.directoryUrl] - default: LE production
   * @param [opts.acmeLib]    - default: require('acme-client'); injectable for tests
   * @param [opts.envelopeVersion] - envelope version written; default AtRestEncryption.WRITE_VERSION
   * @param [opts.log]        - receives a line when the account key could not be rewritten; default console.log
   */
  constructor ({ platformDB, atRestKey, email, directoryUrl, acmeLib, envelopeVersion, log }: { platformDB?: PlatformDB; atRestKey?: Buffer; email?: string | null; directoryUrl?: string; acmeLib?: unknown; envelopeVersion?: number; log?: (msg: string) => void } = {}) {
    if (platformDB == null) throw new Error('CertRenewer: platformDB is required');
    if (!Buffer.isBuffer(atRestKey) || atRestKey.length !== 32) {
      throw new Error('CertRenewer: atRestKey must be a 32-byte Buffer');
    }
    const version = envelopeVersion ?? AtRestEncryption.WRITE_VERSION;
    if (version !== AtRestEncryption.ENVELOPE_VERSION && version !== AtRestEncryption.LEGACY_ENVELOPE_VERSION) {
      throw new Error(`CertRenewer: unsupported envelopeVersion ${version}`);
    }
    this.#platformDB = platformDB;
    this.#atRestKey = atRestKey;
    this.#derivedKey = AtRestEncryption.deriveKey(atRestKey, AT_REST_PURPOSE);
    this.#envelopeVersion = version;
    this.#email = email || null;
    this.#directoryUrl = directoryUrl || AcmeClient.DIRECTORY_PRODUCTION;
    this.#acmeLib = acmeLib;
    this.#log = log ?? console.log;
  }

  /**
   * Retrieve the stored ACME account of this renewer's directory (decrypted)
   * or null. Not on the issuance path: ensureAccount() reads PlatformDB itself.
   */
  async getAccount () {
    const row = await this.#platformDB.getAcmeAccount();
    const found = row ? this.#accountOf(row) : null;
    return found ? this.#decryptAccount(found.entry, found.context) : null;
  }

  #decryptAccount (stored: AccountEntry, context: string): AccountEntry {
    return {
      accountKey: this.#decrypt(stored.accountKey, context).toString('utf8'),
      accountUrl: stored.accountUrl,
      email: stored.email
    };
  }

  /**
   * The stored account of this renewer's directory: its own entry, else the
   * top-level account of an earlier release when it was created on this
   * directory (`legacyAccountDirectory`) and no entry holds it yet.
   */
  #accountOf (row: AccountRow): { entry: AccountEntry; context: string; legacy: boolean } | null {
    const own = row.directories?.[this.#directoryUrl];
    if (own != null) return { entry: own, context: directoryContext(this.#directoryUrl), legacy: false };
    if (!row.accountKey || !row.accountUrl) return null;
    const migrated = Object.values(row.directories ?? {}).some((e) => e.accountUrl === row.accountUrl);
    if (migrated || legacyAccountDirectory(row.accountUrl, this.#directoryUrl) !== this.#directoryUrl) return null;
    return { entry: row, context: ACCOUNT_CONTEXT, legacy: true };
  }

  /**
   * Writes `account` as the entry of this renewer's directory. The top-level
   * account (read by earlier releases) is set when the row has none, and
   * follows the contact of the same account; it is rewritten in the current
   * envelope when it is still in the first one.
   */
  async #storeAccount (row: AccountRow | null, account: AccountEntry): Promise<void> {
    const entry = { accountKey: this.#encrypt(account.accountKey, directoryContext(this.#directoryUrl)), accountUrl: account.accountUrl, email: account.email };
    const top = { accountKey: this.#encrypt(account.accountKey, ACCOUNT_CONTEXT), accountUrl: account.accountUrl, email: account.email };
    let next: AccountRow;
    if (row == null || !row.accountKey || !row.accountUrl) {
      next = { ...(row ?? {}), ...top };
    } else if (row.accountUrl === account.accountUrl) {
      const rewrap = this.#envelopeVersion === AtRestEncryption.ENVELOPE_VERSION &&
        AtRestEncryption.envelopeVersion(row.accountKey) === AtRestEncryption.LEGACY_ENVELOPE_VERSION;
      next = { ...row, email: account.email, ...(rewrap ? { accountKey: top.accountKey } : {}) };
    } else {
      next = { ...row };
    }
    next.directories = { ...(row?.directories ?? {}), [this.#directoryUrl]: entry };
    await this.#platformDB.setAcmeAccount(next);
  }

  /** An envelope of version 1 under the configured key, of version 2 under the derived key and bound to `context`. */
  #decrypt (encoded: string, context: string): Buffer {
    return AtRestEncryption.envelopeVersion(encoded) === AtRestEncryption.LEGACY_ENVELOPE_VERSION
      ? AtRestEncryption.decrypt(encoded, this.#atRestKey)
      : AtRestEncryption.decrypt(encoded, this.#derivedKey, context);
  }

  #encrypt (plaintext: string | Buffer, context: string): string {
    return this.#envelopeVersion === AtRestEncryption.LEGACY_ENVELOPE_VERSION
      ? AtRestEncryption.encrypt(plaintext, this.#atRestKey, '', AtRestEncryption.LEGACY_ENVELOPE_VERSION)
      : AtRestEncryption.encrypt(plaintext, this.#derivedKey, context, AtRestEncryption.ENVELOPE_VERSION);
  }

  /**
   * Idempotent: returns the ACME account of this renewer's directory,
   * creating one (with the configured contact) the first time this is called
   * for the directory. Each directory has its own account (an account exists
   * at one CA only); the account of an earlier release is taken over by the
   * directory it was created on. When the configured contact differs from the
   * stored one, the account is updated at the CA (best effort: a refusal is
   * logged and the account still returned). The account key is encrypted at
   * rest before being handed to PlatformDB; when version-2 envelopes are
   * written, an account in a version-1 envelope is written back once (a
   * failed write is logged and the account still returned).
   *
   * @param [opts.create=true] - false: null when the directory has no account yet
   */
  async ensureAccount ({ create = true }: { create?: boolean } = {}): Promise<AccountEntry | null> {
    const row = await this.#platformDB.getAcmeAccount();
    const found = row ? this.#accountOf(row) : null;
    if (found != null) {
      let account = this.#decryptAccount(found.entry, found.context);
      let rewrite = found.legacy ||
        (this.#envelopeVersion === AtRestEncryption.ENVELOPE_VERSION &&
          AtRestEncryption.envelopeVersion(found.entry.accountKey) === AtRestEncryption.LEGACY_ENVELOPE_VERSION);
      if (account.email !== this.#email) {
        try {
          await AcmeClient.updateAccountContact({ account, email: this.#email, directoryUrl: this.#directoryUrl, acmeLib: this.#acmeLib });
          this.#log(`[acme] contact of the ACME account of ${this.#directoryUrl} updated (${this.#email == null ? 'none' : 'the configured letsEncrypt.email'})`);
          account = { ...account, email: this.#email };
          rewrite = true;
        } catch (err) {
          this.#log('[acme] could not update the contact of the ACME account at the CA (kept as it was, tried again at the next issuance): ' + (err instanceof Error ? err.message : String(err)));
        }
      }
      if (rewrite) {
        try {
          await this.#storeAccount(row, account);
        } catch (err) {
          this.#log('[acme] could not rewrite the ACME account (kept as is): ' + (err instanceof Error ? err.message : String(err)));
        }
      }
      return account;
    }
    if (!create) return null;

    const fresh = await AcmeClient.createAccount({
      email: this.#email,
      directoryUrl: this.#directoryUrl,
      acmeLib: this.#acmeLib
    });
    const account = { accountKey: fresh.accountKey, accountUrl: fresh.accountUrl, email: fresh.email };
    await this.#storeAccount(row, account);
    return account;
  }

  /**
   * Brings the stored account of this renewer's directory in line with the
   * configuration (contact, envelope, the account of an earlier release taken
   * over) without creating one: run when the orchestrator starts on the core
   * that renews. Null when the directory has no account yet (it is created,
   * with the configured contact, at the first issuance).
   */
  async reconcileAccount (): Promise<AccountEntry | null> {
    return this.ensureAccount({ create: false });
  }

  /**
   * Issue (or renew: ACME makes no distinction) a cert and persist it.
   * The keyPem is encrypted at rest before being handed to PlatformDB;
   * the public certPem + chainPem are stored as-is. Creates the ACME
   * account first if none is stored. Returns { hostname, issuedAt, expiresAt }.
   *
   * @param opts.hostname                - e.g. '*.mc.example.com'
   * @param [opts.altNames=[]]           - e.g. ['mc.example.com']
   * @param [opts.dnsWriter]             - { create(name, value), remove(name, value) }; see PlatformDBDnsWriter. Required for DNS-01.
   * @param [opts.http01Store]           - Http01ChallengeStore (set/delete). Required for HTTP-01.
   * @param [opts.challengePriority]     - default (AcmeClient.issueCert): ['dns-01']
   */
  async renew ({ hostname, altNames = [], dnsWriter, http01Store, challengePriority }: { hostname?: string; altNames?: string[]; dnsWriter?: DnsWriter; http01Store?: { set: (token: string, ka: string) => void; delete: (token: string) => void }; challengePriority?: string[] } = {}) {
    if (!hostname) throw new Error('CertRenewer.renew: hostname is required');
    // We need ONE of dnsWriter or http01Store, depending on the challenge
    // the ACME server picks from challengePriority. Only a structurally
    // valid consumer counts; a challenge of a type with no valid consumer
    // fails in challengeCreateFn.
    const hasDns = dnsWriter != null && typeof dnsWriter.create === 'function' && typeof dnsWriter.remove === 'function';
    const hasHttp = http01Store != null && typeof http01Store.set === 'function' && typeof http01Store.delete === 'function';
    if (!hasDns && !hasHttp) {
      throw new Error('CertRenewer.renew: at least one of dnsWriter / http01Store is required');
    }

    const account = (await this.ensureAccount()) as AccountEntry;
    const result = await AcmeClient.issueCert({
      commonName: hostname,
      altNames,
      account,
      challengePriority,
      directoryUrl: this.#directoryUrl,
      challengeCreateFn: async (authz: AcmeAuthz, challenge: AcmeChallenge, keyAuthorization: string) => {
        const type = (challenge && challenge.type) || 'dns-01';
        if (type === 'dns-01') {
          if (!hasDns) throw new Error('CertRenewer.renew: dns-01 challenge but no dnsWriter provided');
          const name = acmeChallengeName(authz.identifier.value);
          await dnsWriter!.create(name, keyAuthorization);
        } else if (type === 'http-01') {
          if (!hasHttp) throw new Error('CertRenewer.renew: http-01 challenge but no http01Store provided');
          http01Store!.set(challenge.token, keyAuthorization);
        } else {
          throw new Error(`CertRenewer.renew: unsupported challenge type "${type}"`);
        }
      },
      challengeRemoveFn: async (authz: AcmeAuthz, challenge: AcmeChallenge, keyAuthorization: string) => {
        const type = (challenge && challenge.type) || 'dns-01';
        if (type === 'dns-01') {
          if (!hasDns) return;
          const name = acmeChallengeName(authz.identifier.value);
          await dnsWriter!.remove(name, keyAuthorization);
        } else if (type === 'http-01') {
          if (!hasHttp) return;
          http01Store!.delete(challenge.token);
        }
      },
      acmeLib: this.#acmeLib
    });

    await this.#platformDB.setCertificate(hostname, {
      certPem: result.certPem,
      chainPem: result.chainPem,
      keyPem: this.#encrypt(result.keyPem, certContext(hostname)),
      issuedAt: result.issuedAt,
      expiresAt: result.expiresAt
    });
    return {
      hostname,
      issuedAt: result.issuedAt,
      expiresAt: result.expiresAt
    };
  }

  /**
   * Retrieve a stored cert with its keyPem decrypted, or null. Other fields
   * (certPem, chainPem, issuedAt, expiresAt) pass through unchanged.
   */
  async getCertificate (hostname: string) {
    const stored = await this.#platformDB.getCertificate(hostname);
    if (!stored) return null;
    return {
      certPem: stored.certPem,
      chainPem: stored.chainPem,
      keyPem: this.#decrypt(stored.keyPem, certContext(hostname)).toString('utf8'),
      issuedAt: stored.issuedAt,
      expiresAt: stored.expiresAt
    };
  }
}

/**
 * Minimal DNS writer backed by PlatformDB's setDnsRecord / deleteDnsRecord
 * (multi-core with embedded DNS). After setDnsRecord, waits `waitMs`
 * (default 30 s) for the record to propagate before LE's geo-distributed
 * resolvers query it; an early test measured about 15 s needed.
 */
class PlatformDBDnsWriter {
  #platformDB: PlatformDB;
  #dnsServer: DnsServerLike | null;
  #waitMs: number;
  constructor ({ platformDB, dnsServer = null, waitMs = 30000 }: { platformDB?: PlatformDB; dnsServer?: DnsServerLike | null; waitMs?: number }) {
    if (platformDB == null) throw new Error('PlatformDBDnsWriter: platformDB is required');
    this.#platformDB = platformDB;
    this.#dnsServer = dnsServer;
    this.#waitMs = waitMs;
  }

  /**
   * Write a TXT record; append to any existing TXT values for the same
   * name so multiple outstanding challenges can coexist (LE may ask for
   * both the apex and the wildcard in the same order).
   *
   * If a `dnsServer` was provided, force a refresh from PlatformDB right
   * after the write so the record is visible in the in-memory zone before
   * we notify LE to validate. Without it, the record is only visible
   * after the next periodic refresh (default 30s), often causing LE to
   * time out on "No TXT records found".
   */
  async create (name: string, value: string) {
    const existing = await this.#platformDB.getDnsRecord(name);
    const priorTxt = (existing && Array.isArray(existing.txt)) ? existing.txt : [];
    const merged = priorTxt.includes(value) ? priorTxt : [...priorTxt, value];
    await this.#platformDB.setDnsRecord(name, { ...(existing || {}), txt: merged });
    if (this.#dnsServer && typeof this.#dnsServer.refreshFromPlatform === 'function') {
      await this.#dnsServer.refreshFromPlatform();
    }
    if (this.#waitMs > 0) await new Promise(resolve => setTimeout(resolve, this.#waitMs));
  }

  /**
   * Drop `value` from the TXT record; delete the record when no value is
   * left. Refreshes the DNS server like create(), without the wait.
   */
  async remove (name: string, value: string) {
    const existing = await this.#platformDB.getDnsRecord(name);
    if (!existing) return;
    const txt = (existing.txt || []).filter((v: string) => v !== value);
    if (txt.length === 0) {
      await this.#platformDB.deleteDnsRecord(name);
    } else {
      await this.#platformDB.setDnsRecord(name, { ...existing, txt });
    }
    if (this.#dnsServer && typeof this.#dnsServer.refreshFromPlatform === 'function') {
      await this.#dnsServer.refreshFromPlatform();
    }
  }
}

/**
 * Short-form subdomain key for the _acme-challenge TXT record.
 *
 * The full record's FQDN is `_acme-challenge.{zone}`, but our
 * embedded DNS server (components/dns-server/src/DnsServer.ts) matches
 * on the short form relative to `dns.domain`: it extracts
 * `prefix = qname.slice(0, -(domain.length + 1))` and looks it up in its
 * static entries. So for a cert covering
 * `*.example.com + example.com` with `dns.domain: example.com`, the
 * PlatformDB key is just `_acme-challenge`; the FQDN shape silently
 * fails to resolve during LE validation.
 *
 * The identifier is ignored: the DNS-01 challenges of `*.Z` and `Z` both
 * land at the same `_acme-challenge.Z` TXT record, with multiple values.
 * The argument is kept for API stability and future multi-zone support.
 *
 * @param _identifierValue - LE authz identifier (e.g. `*.example.com`)
 */
function acmeChallengeName (_identifierValue: string): string {
  return '_acme-challenge';
}

export { AT_REST_PURPOSE, CertRenewer, PlatformDBDnsWriter, acmeChallengeName, legacyAccountDirectory };
