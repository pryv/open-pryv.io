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

const crypto = require('node:crypto');
const AtRestEncryption = require('./AtRestEncryption.ts');
const AcmeClient = require('./AcmeClient.ts');
const { ACME_ACCOUNT_ROW, certificateRow } = require('./atRestKeys.ts');

const AT_REST_PURPOSE = 'pryv-at-rest-tls-v1';

type AccountEntry = { accountKey: string; accountUrl: string; email: string | null };
/** The stored row: the top-level account of earlier releases, and the account of each directory. */
type AccountRow = AccountEntry & { directories?: Record<string, AccountEntry> };
type StoredCert = { certPem: string; chainPem?: string; keyPem: string; issuedAt: number; expiresAt: number };
type PlatformDB = {
  getAcmeAccount (): Promise<AccountRow | null>;
  setAcmeAccount (acc: AccountRow): Promise<unknown>;
  getCertificate (hostname: string): Promise<StoredCert | null>;
  setCertificate (hostname: string, cert: StoredCert): Promise<unknown>;
  listCertificates? (): Promise<Array<{ hostname: string }>>;
  getDnsRecord (name: string): Promise<{ txt?: string[]; [k: string]: unknown } | null>;
  setDnsRecord (name: string, record: Record<string, unknown>): Promise<unknown>;
  deleteDnsRecord (name: string): Promise<unknown>;
  /** When both are there, a certificate row or the account row is rewritten only if unchanged since it was read (one conditional write). */
  getPlatformKv? (key: string): Promise<string | null>;
  replacePlatformKvIfValue? (key: string, expected: string, next: string | null): Promise<boolean>;
};

/** A configured key and the key derived from it for this purpose (version-2 envelopes). */
type KeyPair = { raw: Buffer; derived: Buffer };

function keyPairOf (raw: Buffer): KeyPair {
  return { raw, derived: AtRestEncryption.deriveKey(raw, AT_REST_PURPOSE) };
}

function isAuthFailure (err: unknown): boolean {
  return err instanceof Error && (err as Error & { code?: unknown }).code === AtRestEncryption.AUTH_FAILED;
}

/**
 * Opens an envelope under `current`, then under `previous`: its plaintext and
 * whether `previous` opened it, or null when neither key opens it. A version-1
 * envelope is opened with the configured key, a version-2 one with the derived
 * key and `context`. Throws on anything but a wrong key (an envelope this
 * release does not read, a damaged one).
 */
function openEnvelope (encoded: string, context: string, current: KeyPair, previous: KeyPair | null): { plaintext: Buffer; previous: boolean } | null {
  const legacy = AtRestEncryption.envelopeVersion(encoded) === AtRestEncryption.LEGACY_ENVELOPE_VERSION;
  for (const [keys, isPrevious] of [[current, false], [previous, true]] as Array<[KeyPair | null, boolean]>) {
    if (keys == null) continue;
    try {
      const plaintext = legacy
        ? AtRestEncryption.decrypt(encoded, keys.raw)
        : AtRestEncryption.decrypt(encoded, keys.derived, context);
      return { plaintext, previous: isPrevious };
    } catch (err) {
      if (!isAuthFailure(err)) throw err;
    }
  }
  return null;
}

/** What the operator does about the row `row` of `kind` (`certificate`, `ACME account`) that opens under neither at-rest key. */
function atRestFix (kind: string, row: string): string {
  const hostname = row.startsWith('tls-cert/') ? row.slice('tls-cert/'.length) : null;
  return 'set letsEncrypt.atRestKeyPrevious to the key it was sealed under (the former letsEncrypt.atRestKey), the same on every ' +
    'core, and restart; if that key is lost or was exposed, remove the row with `node bin/certificates.js drop --yes' +
    (kind === 'certificate'
      ? ` --hostname '${hostname}'\` (and the ACME account row with \`drop --yes --account-only\` too when \`node bin/certificates.js status\` ` +
        'shows it under neither key) so that the certRenewer core issues afresh'
      : ' --account-only` (the certificate rows are kept) so that the certRenewer core registers a new account at its next issuance');
}

/**
 * A row of the platform store that opens under neither at-rest key. Its
 * message names the row, never a value; `fix` is the operator's fix, logged
 * once in full (see `CertRenewer`).
 */
class AtRestKeyError extends Error {
  row: string;
  kind: string;
  fix: string;
  constructor (kind: string, row: string) {
    super(`the ${kind} row ${row} opens neither under letsEncrypt.atRestKey nor under letsEncrypt.atRestKeyPrevious`);
    this.name = 'AtRestKeyError';
    this.row = row;
    this.kind = kind;
    this.fix = atRestFix(kind, row);
  }
}

/**
 * The lines already logged by this process, by row and envelope (a digest,
 * never the envelope): a row read every minute is reported once, and again
 * only when it changes.
 */
const reported = new Set<string>();

function envelopeTag (what: string, row: string, encoded: string): string {
  return what + '|' + row + '|' + crypto.createHash('sha256').update(encoded).digest('hex').slice(0, 16);
}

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
  /**
   * The configured key (`raw`: the envelopes written before the
   * purpose-derived key, version 1) and the key of the version-2 envelopes,
   * derived from it for this purpose.
   */
  #keys: KeyPair;
  /** The same for `letsEncrypt.atRestKeyPrevious`, tried when the key in effect does not open an envelope; null when unset. */
  #previousKeys: KeyPair | null;
  /** Whether this core writes the rows (the `certRenewer` core): a row opened with the previous key is rewritten. */
  #writer: boolean;
  /** The envelope version written (1: configured key, no context; 2: derived key, bound to its row). */
  #envelopeVersion: number;
  #email: string | null;
  #directoryUrl: string;
  #acmeLib: unknown;
  #log: (msg: string) => void;

  /**
   * @param opts.platformDB   - needs setAcmeAccount/getAcmeAccount/setCertificate/getCertificate
   * @param opts.atRestKey    - 32-byte symmetric key for encrypting private-key material (throws otherwise)
   * @param [opts.atRestKeyPrevious] - 32-byte key a row is tried with when `atRestKey` does not open it (the former key, during a rotation; throws when not 32 bytes)
   * @param [opts.writer=false] - true on the core that writes the rows (the `certRenewer` core): a row opened with the previous key is rewritten there, and left for it elsewhere
   * @param [opts.email]      - ACME account contact; optional (none when absent)
   * @param [opts.directoryUrl] - default: LE production
   * @param [opts.acmeLib]    - default: require('acme-client'); injectable for tests
   * @param [opts.envelopeVersion] - envelope version written; default AtRestEncryption.WRITE_VERSION
   * @param [opts.log]        - receives the lines about the rows (rewritten, not rewritten, opening under neither key); default console.log
   */
  constructor ({ platformDB, atRestKey, atRestKeyPrevious, writer, email, directoryUrl, acmeLib, envelopeVersion, log }: { platformDB?: PlatformDB; atRestKey?: Buffer; atRestKeyPrevious?: Buffer | null; writer?: boolean; email?: string | null; directoryUrl?: string; acmeLib?: unknown; envelopeVersion?: number; log?: (msg: string) => void } = {}) {
    if (platformDB == null) throw new Error('CertRenewer: platformDB is required');
    if (!Buffer.isBuffer(atRestKey) || atRestKey.length !== 32) {
      throw new Error('CertRenewer: atRestKey must be a 32-byte Buffer');
    }
    if (atRestKeyPrevious != null && (!Buffer.isBuffer(atRestKeyPrevious) || atRestKeyPrevious.length !== 32)) {
      throw new Error('CertRenewer: atRestKeyPrevious must be a 32-byte Buffer');
    }
    const version = envelopeVersion ?? AtRestEncryption.WRITE_VERSION;
    if (version !== AtRestEncryption.ENVELOPE_VERSION && version !== AtRestEncryption.LEGACY_ENVELOPE_VERSION) {
      throw new Error(`CertRenewer: unsupported envelopeVersion ${version}`);
    }
    this.#platformDB = platformDB;
    this.#keys = keyPairOf(atRestKey);
    this.#previousKeys = atRestKeyPrevious != null && !atRestKeyPrevious.equals(atRestKey) ? keyPairOf(atRestKeyPrevious) : null;
    this.#writer = writer === true;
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
    return found ? this.#decryptAccount(found.entry, found.context).account : null;
  }

  #decryptAccount (stored: AccountEntry, context: string): { account: AccountEntry; previous: boolean } {
    const opened = this.#openRow('ACME account', ACME_ACCOUNT_ROW, stored.accountKey, context);
    return {
      account: { accountKey: opened.plaintext.toString('utf8'), accountUrl: stored.accountUrl, email: stored.email },
      previous: opened.previous
    };
  }

  /**
   * Opens an envelope of `row` under the key in effect, then under the
   * previous key. When neither opens it, logs once (per row and envelope) what
   * the operator does about it, and throws an `AtRestKeyError`.
   */
  #openRow (kind: string, row: string, encoded: string, context: string): { plaintext: Buffer; previous: boolean } {
    const opened = openEnvelope(encoded, context, this.#keys, this.#previousKeys);
    if (opened != null) return opened;
    this.#logOnce(envelopeTag('unopened', row, encoded), `[acme] ERROR: the ${kind} row ${row} of the platform store opens neither under ` +
      'letsEncrypt.atRestKey nor under letsEncrypt.atRestKeyPrevious' + (this.#previousKeys == null ? ' (not set)' : '') +
      ': it was sealed under another key (or moved from another row, or altered). ' +
      (kind === 'certificate'
        ? 'Its certificate is not written to disk on this core' + (this.#writer ? ', and not renewed,' : '') + ' while it stays.'
        : 'No certificate is issued while it stays.') +
      ' Fix: ' + atRestFix(kind, row) + '. Nothing is removed automatically.');
    throw new AtRestKeyError(kind, row);
  }

  #logOnce (tag: string, line: string): void {
    if (reported.has(tag)) return;
    reported.add(tag);
    this.#log(line);
  }

  /** Whether an envelope opens under the previous key only (false when it opens under the key in effect, neither, or cannot be read). */
  #underPrevious (encoded: unknown, context: string): boolean {
    if (this.#previousKeys == null || typeof encoded !== 'string' || encoded === '') return false;
    try {
      return openEnvelope(encoded, context, this.#keys, this.#previousKeys)?.previous === true;
    } catch {
      return false;
    }
  }

  /** The envelopes of the account row (the top-level account, each directory's) that open under the previous key only. */
  #accountEnvelopesUnderPrevious (row: AccountRow | null): number {
    if (row == null || this.#previousKeys == null) return 0;
    let count = this.#underPrevious(row.accountKey, ACCOUNT_CONTEXT) ? 1 : 0;
    for (const [url, entry] of Object.entries(row.directories ?? {})) {
      if (this.#underPrevious(entry?.accountKey, directoryContext(url))) count++;
    }
    return count;
  }

  /** `encoded` sealed again under the key in effect when it opens under the previous key only; as it is otherwise. */
  #resealed (encoded: string, context: string): string {
    if (!this.#underPrevious(encoded, context)) return encoded;
    const opened = openEnvelope(encoded, context, this.#keys, this.#previousKeys);
    return opened == null ? encoded : this.#encrypt(opened.plaintext, context);
  }

  /** `row` with every envelope that opens under the previous key only sealed again under the key in effect (the entry of `except`, a directory URL, as it is). */
  #resealedAccountRow (row: AccountRow, except: string | null = null): AccountRow {
    const next: AccountRow = { ...row };
    if (next.accountKey) next.accountKey = this.#resealed(next.accountKey, ACCOUNT_CONTEXT);
    if (row.directories != null) {
      next.directories = { ...row.directories };
      for (const [url, entry] of Object.entries(row.directories)) {
        if (url !== except && entry?.accountKey) next.directories[url] = { ...entry, accountKey: this.#resealed(entry.accountKey, directoryContext(url)) };
      }
    }
    return next;
  }

  /**
   * The account row, and its stored text (`raw`, null when there is no row)
   * when the platform store has the conditional write; `raw` is undefined
   * otherwise.
   */
  async #readAccountRow (): Promise<{ row: AccountRow | null; raw?: string | null }> {
    const db = this.#platformDB;
    if (typeof db.getPlatformKv === 'function' && typeof db.replacePlatformKvIfValue === 'function') {
      const raw = await db.getPlatformKv(ACME_ACCOUNT_ROW);
      return { row: raw == null ? null : JSON.parse(raw) as AccountRow, raw };
    }
    return { row: await db.getAcmeAccount() };
  }

  /**
   * Writes `next` as the account row: when its stored text is known (`raw`),
   * only if the row still holds it, in one conditional write (false when it
   * changed or was removed meanwhile); otherwise as it is.
   */
  async #writeAccountRow (raw: string | null | undefined, next: AccountRow): Promise<boolean> {
    if (typeof raw === 'string') return await this.#platformDB.replacePlatformKvIfValue!(ACME_ACCOUNT_ROW, raw, JSON.stringify(next));
    await this.#platformDB.setAcmeAccount(next);
    return true;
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
   * The account row with `account` as the entry of this renewer's directory.
   * The top-level account (read by earlier releases) is set when the row has
   * none, and follows the contact of the same account; it is rewritten in the
   * current envelope when it is still in the first one. On a writer, the
   * other envelopes of the row still under the previous key move with it
   * (`resealed`: how many).
   */
  #nextAccountRow (row: AccountRow | null, account: AccountEntry): { next: AccountRow; resealed: number } {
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
    const resealed = this.#writer ? this.#accountEnvelopesUnderPrevious(row) : 0;
    return { next: resealed > 0 ? this.#resealedAccountRow(next, this.#directoryUrl) : next, resealed };
  }

  /**
   * Writes `account` as the entry of this renewer's directory (see
   * `#nextAccountRow`), on the row as `read`. With the conditional write, only
   * while the row is still what was read, so that a removal meanwhile
   * (`bin/certificates.js drop --account`) is not undone: a new account
   * (`fresh`) is then written on the row read again, so that it is kept;
   * a rewrite of the stored account is not done (false).
   */
  async #storeAccount (read: { row: AccountRow | null; raw?: string | null }, account: AccountEntry, fresh: boolean): Promise<boolean> {
    let { next, resealed } = this.#nextAccountRow(read.row, account);
    if (!(await this.#writeAccountRow(read.raw, next))) {
      if (!fresh) return false;
      const again = await this.#readAccountRow();
      ({ next, resealed } = this.#nextAccountRow(again.row, account));
      if (!(await this.#writeAccountRow(again.raw, next))) {
        throw new Error(`the ACME account row ${ACME_ACCOUNT_ROW} changed twice while the new account was written`);
      }
    }
    if (resealed > 0) {
      this.#log(`[acme] the ACME account row ${ACME_ACCOUNT_ROW} held ${resealed} key(s) sealed under letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey`);
    }
    return true;
  }

  /**
   * On the writer, while `letsEncrypt.atRestKeyPrevious` is set: seals again
   * under the key in effect every envelope that opens under the previous key
   * only, whatever this core serves: every certificate row (a row of another
   * hostname, which nothing reads, included) and every key of the account row
   * (the accounts of directories not in use included; no account is created).
   * Each row with the same conditional write as a rewrite at read, and one
   * line per row rewritten. Run when the orchestrator starts on the
   * certRenewer core, so that the rotation ends (`bin/certificates.js
   * status`). A row that opens under neither key, or that this release does
   * not read, is left as it is (`status` reports it). Returns the rows
   * rewritten.
   */
  async resealPreviousRows (): Promise<string[]> {
    if (!this.#writer || this.#previousKeys == null) return [];
    const rewritten: string[] = [];
    const db = this.#platformDB;
    const listed = typeof db.listCertificates === 'function' ? await db.listCertificates() : [];
    for (const { hostname } of listed) {
      const stored = await db.getCertificate(hostname);
      if (stored == null || typeof stored.keyPem !== 'string' || stored.keyPem === '') continue;
      let opened: { plaintext: Buffer; previous: boolean } | null;
      try {
        opened = openEnvelope(stored.keyPem, certContext(hostname), this.#keys, this.#previousKeys);
      } catch {
        continue;
      }
      if (opened?.previous === true && await this.#certificateUnderPrevious(hostname, stored, opened.plaintext)) rewritten.push(certificateRow(hostname));
    }
    const read = await this.#readAccountRow();
    const count = this.#accountEnvelopesUnderPrevious(read.row);
    if (read.row != null && count > 0 && await this.#writeAccountRow(read.raw, this.#resealedAccountRow(read.row))) {
      this.#log(`[acme] the ACME account row ${ACME_ACCOUNT_ROW} held ${count} key(s) sealed under letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey`);
      rewritten.push(ACME_ACCOUNT_ROW);
    }
    return rewritten;
  }

  #encrypt (plaintext: string | Buffer, context: string): string {
    return this.#envelopeVersion === AtRestEncryption.LEGACY_ENVELOPE_VERSION
      ? AtRestEncryption.encrypt(plaintext, this.#keys.raw, '', AtRestEncryption.LEGACY_ENVELOPE_VERSION)
      : AtRestEncryption.encrypt(plaintext, this.#keys.derived, context, AtRestEncryption.ENVELOPE_VERSION);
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
   * failed write is logged and the account still returned). On a writer, a
   * row holding a key sealed under `letsEncrypt.atRestKeyPrevious` is written
   * back under `letsEncrypt.atRestKey` the same way. A row that opens under
   * neither key throws an `AtRestKeyError` (logged once). A row that changes
   * between the read and the write (removed with `bin/certificates.js drop
   * --account`) is read again, once, rather than written back.
   *
   * @param [opts.create=true] - false: null when the directory has no account yet
   */
  async ensureAccount ({ create = true }: { create?: boolean } = {}): Promise<AccountEntry | null> {
    return this.#ensureAccount(create, false);
  }

  async #ensureAccount (create: boolean, again: boolean): Promise<AccountEntry | null> {
    const read = await this.#readAccountRow();
    const row = read.row;
    const found = row ? this.#accountOf(row) : null;
    if (found != null) {
      let account = this.#decryptAccount(found.entry, found.context).account;
      let rewrite = found.legacy ||
        (this.#envelopeVersion === AtRestEncryption.ENVELOPE_VERSION &&
          AtRestEncryption.envelopeVersion(found.entry.accountKey) === AtRestEncryption.LEGACY_ENVELOPE_VERSION) ||
        (this.#writer && this.#accountEnvelopesUnderPrevious(row) > 0);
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
          if (!(await this.#storeAccount(read, account, false))) {
            if (!again) return this.#ensureAccount(create, true);
            this.#log(`[acme] the ACME account row ${ACME_ACCOUNT_ROW} changed while it was rewritten: left as it is now (rewritten at the next issuance)`);
          }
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
    await this.#storeAccount(read, account, true);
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
   * (certPem, chainPem, issuedAt, expiresAt) pass through unchanged. A row
   * whose key opens under `letsEncrypt.atRestKeyPrevious` only is rewritten
   * under `letsEncrypt.atRestKey` on a writer (logged once; a failure is
   * logged and tried again at the next read), and left for the writer on a
   * core that only reads. A row that opens under neither key throws an
   * `AtRestKeyError` (logged once).
   */
  async getCertificate (hostname: string) {
    const stored = await this.#platformDB.getCertificate(hostname);
    if (!stored) return null;
    const row = certificateRow(hostname);
    const opened = this.#openRow('certificate', row, stored.keyPem, certContext(hostname));
    if (opened.previous) await this.#certificateUnderPrevious(hostname, stored, opened.plaintext);
    return {
      certPem: stored.certPem,
      chainPem: stored.chainPem,
      keyPem: opened.plaintext.toString('utf8'),
      issuedAt: stored.issuedAt,
      expiresAt: stored.expiresAt
    };
  }

  /** A certificate row that opened under the previous key: rewritten on the writer (true when it was), said once elsewhere. */
  async #certificateUnderPrevious (hostname: string, stored: StoredCert, plaintext: Buffer): Promise<boolean> {
    const row = certificateRow(hostname);
    if (!this.#writer) {
      this.#logOnce(envelopeTag('previous', row, stored.keyPem), `[acme] the certificate row ${row} opens under letsEncrypt.atRestKeyPrevious only: ` +
        'the certRenewer core rewrites it under letsEncrypt.atRestKey (keep letsEncrypt.atRestKeyPrevious here until ' +
        '`node bin/certificates.js status` shows every row under the key in effect)');
      return false;
    }
    try {
      if (await this.#rewriteCertificate(hostname, stored, plaintext)) {
        this.#log(`[acme] the certificate row ${row} was sealed under letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey`);
        return true;
      }
    } catch (err) {
      this.#logOnce(envelopeTag('not-rewritten', row, stored.keyPem), `[acme] the certificate row ${row} opens under letsEncrypt.atRestKeyPrevious ` +
        'only and could not be rewritten under letsEncrypt.atRestKey (tried again at the next read): ' + (err instanceof Error ? err.message : String(err)));
    }
    return false;
  }

  /**
   * Writes the certificate row of `hostname` again with its key sealed under
   * the key in effect, only when the row still holds the key read (a renewal
   * meanwhile is kept): false when it changed. With the platform store's
   * conditional write, in one statement; otherwise after reading it again.
   */
  async #rewriteCertificate (hostname: string, stored: StoredCert, plaintext: Buffer): Promise<boolean> {
    const keyPem = this.#encrypt(plaintext, certContext(hostname));
    const db = this.#platformDB;
    if (typeof db.getPlatformKv === 'function' && typeof db.replacePlatformKvIfValue === 'function') {
      const row = certificateRow(hostname);
      const raw = await db.getPlatformKv(row);
      if (raw == null) return false;
      const current = JSON.parse(raw) as StoredCert;
      if (current?.keyPem !== stored.keyPem) return false;
      return await db.replacePlatformKvIfValue(row, raw, JSON.stringify({ ...current, keyPem }));
    }
    const current = await db.getCertificate(hostname);
    if (current == null || current.keyPem !== stored.keyPem) return false;
    await db.setCertificate(hostname, { ...current, keyPem });
    return true;
  }
}

type RowState = 'current' | 'previous' | 'neither' | 'unreadable';
export type AtRestRowReport = { row: string; part: string; state: RowState; detail?: string; accountUrl?: string };

/**
 * Under which key each envelope of the certificate rows and the ACME account
 * row opens: `current` (`letsEncrypt.atRestKey`), `previous`
 * (`letsEncrypt.atRestKeyPrevious`), `neither`, or `unreadable` (not an
 * envelope this release reads; `detail` says why). Reads only; never a key.
 * `part`: `account` (the top-level account of an earlier release),
 * `directory <url>` (the account of an ACME directory) or `key` (a
 * certificate's private key); an account part carries its `accountUrl`
 * (the account URI a CAA record pins, RFC 8657).
 */
async function atRestRowsReport (platformDB: Omit<PlatformDB, 'listCertificates'> & { listCertificates (): Promise<Array<{ hostname: string }>> }, { atRestKey, atRestKeyPrevious = null }: { atRestKey: Buffer; atRestKeyPrevious?: Buffer | null }): Promise<AtRestRowReport[]> {
  const current = keyPairOf(atRestKey);
  const previous = atRestKeyPrevious != null && !atRestKeyPrevious.equals(atRestKey) ? keyPairOf(atRestKeyPrevious) : null;
  const stateOf = (encoded: unknown, context: string): { state: RowState; detail?: string } => {
    if (typeof encoded !== 'string' || encoded === '') return { state: 'unreadable', detail: 'no key' };
    try {
      const opened = openEnvelope(encoded, context, current, previous);
      return { state: opened == null ? 'neither' : opened.previous ? 'previous' : 'current' };
    } catch (err) {
      return { state: 'unreadable', detail: err instanceof Error ? err.message : String(err) };
    }
  };
  const out: AtRestRowReport[] = [];
  const account = await platformDB.getAcmeAccount();
  const urlOf = (entry: { accountUrl?: unknown } | null | undefined) => typeof entry?.accountUrl === 'string' && entry.accountUrl !== '' ? { accountUrl: entry.accountUrl } : {};
  if (account != null) {
    if (account.accountKey) out.push({ row: ACME_ACCOUNT_ROW, part: 'account', ...stateOf(account.accountKey, ACCOUNT_CONTEXT), ...urlOf(account) });
    for (const [url, entry] of Object.entries(account.directories ?? {})) {
      out.push({ row: ACME_ACCOUNT_ROW, part: 'directory ' + url, ...stateOf(entry?.accountKey, directoryContext(url)), ...urlOf(entry) });
    }
  }
  for (const { hostname } of await platformDB.listCertificates()) {
    const cert = await platformDB.getCertificate(hostname);
    if (cert == null) continue;
    out.push({ row: certificateRow(hostname), part: 'key', ...stateOf(cert.keyPem, certContext(hostname)) });
  }
  return out;
}

/**
 * The URL of the stored ACME account of `directoryUrl` (the directory in
 * use), as the renewer picks it: the directory's own entry, else the
 * top-level account of an earlier release when it was created on that
 * directory and no entry holds it yet. Empty when the row has none (no
 * account registered yet for that directory). Reads the row's public part
 * only (no key opened).
 */
function storedAccountUrlsOf (row: AccountRow | null, directoryUrl: string): string[] {
  if (row == null) return [];
  const own = row.directories?.[directoryUrl];
  if (typeof own?.accountUrl === 'string' && own.accountUrl !== '') return [own.accountUrl];
  if (typeof row.accountUrl !== 'string' || row.accountUrl === '' || !row.accountKey) return [];
  const migrated = Object.values(row.directories ?? {}).some((e) => e?.accountUrl === row.accountUrl);
  return !migrated && legacyAccountDirectory(row.accountUrl, directoryUrl) === directoryUrl ? [row.accountUrl] : [];
}

/** An ACME account of the account row, opened (`account`) or not (`problem`: why). */
export type StoredAcmeAccount = { part: string; directoryUrl: string | null; accountUrl: string; account: AccountEntry | null; problem: string | null };

/**
 * The distinct ACME accounts of the account row, each with the directory it
 * belongs to, opened under the configured keys: an entry per directory, and
 * the top-level account of an earlier release unless an entry holds it (its
 * directory judged as the renewer does, against `directoryUrl`, the
 * directory in use). An account whose key opens under neither key, or whose
 * directory cannot be told, comes with a `problem` and no key. Reads only.
 */
async function storedAcmeAccounts (platformDB: Pick<PlatformDB, 'getAcmeAccount'>, { atRestKey, atRestKeyPrevious = null, directoryUrl }: { atRestKey: Buffer; atRestKeyPrevious?: Buffer | null; directoryUrl: string }): Promise<StoredAcmeAccount[]> {
  const row = await platformDB.getAcmeAccount();
  if (row == null) return [];
  const current = keyPairOf(atRestKey);
  const previous = atRestKeyPrevious != null && !atRestKeyPrevious.equals(atRestKey) ? keyPairOf(atRestKeyPrevious) : null;
  const open = (part: string, directory: string | null, entry: AccountEntry, context: string): StoredAcmeAccount => {
    const base = { part, directoryUrl: directory, accountUrl: entry.accountUrl };
    if (directory == null) return { ...base, account: null, problem: 'its ACME directory cannot be told from its URL' };
    let opened: { plaintext: Buffer } | null;
    try {
      opened = typeof entry.accountKey === 'string' && entry.accountKey !== '' ? openEnvelope(entry.accountKey, context, current, previous) : null;
    } catch (err) {
      return { ...base, account: null, problem: 'unreadable: ' + (err instanceof Error ? err.message : String(err)) };
    }
    if (opened == null) return { ...base, account: null, problem: 'its key opens neither under letsEncrypt.atRestKey nor under letsEncrypt.atRestKeyPrevious' };
    return { ...base, account: { accountKey: opened.plaintext.toString('utf8'), accountUrl: entry.accountUrl, email: entry.email }, problem: null };
  };
  const out: StoredAcmeAccount[] = [];
  for (const [url, entry] of Object.entries(row.directories ?? {})) {
    if (entry?.accountUrl) out.push(open('directory ' + url, url, entry, directoryContext(url)));
  }
  if (row.accountKey && row.accountUrl && !out.some((a) => a.accountUrl === row.accountUrl)) {
    out.push(open('account', legacyAccountDirectory(row.accountUrl, directoryUrl), row, ACCOUNT_CONTEXT));
  }
  return out;
}

/**
 * Minimal DNS writer backed by PlatformDB's setDnsRecord / deleteDnsRecord
 * (multi-core with embedded DNS). After setDnsRecord, waits for the record
 * to propagate before LE's geo-distributed resolvers query it: with
 * `waitForPropagation` (see `dnsPropagation.ts`), until every nameserver of
 * the zone answers it; otherwise `waitMs` (default 30 s; an early test
 * measured about 15 s needed).
 */
class PlatformDBDnsWriter {
  #platformDB: PlatformDB;
  #dnsServer: DnsServerLike | null;
  #waitMs: number;
  #waitForPropagation: ((name: string, value: string) => Promise<unknown>) | null;
  #queue: Promise<void> = Promise.resolve();
  constructor ({ platformDB, dnsServer = null, waitMs = 30000, waitForPropagation = null }: { platformDB?: PlatformDB; dnsServer?: DnsServerLike | null; waitMs?: number; waitForPropagation?: ((name: string, value: string) => Promise<unknown>) | null }) {
    if (platformDB == null) throw new Error('PlatformDBDnsWriter: platformDB is required');
    this.#platformDB = platformDB;
    this.#dnsServer = dnsServer;
    this.#waitMs = waitMs;
    this.#waitForPropagation = waitForPropagation;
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
   *
   * The challenges of one order are created at the same time (one per
   * name): the read and the write of the record run one at a time, so that
   * neither value is lost; the waits run side by side.
   */
  async create (name: string, value: string) {
    await this.#oneAtATime(async () => {
      const existing = await this.#platformDB.getDnsRecord(name);
      const priorTxt = (existing && Array.isArray(existing.txt)) ? existing.txt : [];
      const merged = priorTxt.includes(value) ? priorTxt : [...priorTxt, value];
      await this.#platformDB.setDnsRecord(name, { ...(existing || {}), txt: merged });
      if (this.#dnsServer && typeof this.#dnsServer.refreshFromPlatform === 'function') {
        await this.#dnsServer.refreshFromPlatform();
      }
    });
    if (this.#waitForPropagation != null) {
      await this.#waitForPropagation(name, value);
    } else if (this.#waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.#waitMs));
    }
  }

  /**
   * Drop `value` from the TXT record; delete the record when no value is
   * left. Refreshes the DNS server like create(), without the wait.
   */
  async remove (name: string, value: string) {
    await this.#oneAtATime(async () => {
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
    });
  }

  /**
   * Runs `work` after the read-and-write in progress on this writer, whatever
   * its outcome: the queue never rejects (its failure goes to its own caller).
   */
  #oneAtATime (work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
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

export { AT_REST_PURPOSE, AtRestKeyError, CertRenewer, PlatformDBDnsWriter, acmeChallengeName, legacyAccountDirectory, atRestRowsReport, storedAcmeAccounts, storedAccountUrlsOf };
