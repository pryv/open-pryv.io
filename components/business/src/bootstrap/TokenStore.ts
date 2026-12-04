/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * One-time join-token lifecycle.
 *
 * Tokens are minted by the bootstrap CLI on the issuing core and consumed
 * by that same core's ack endpoint when the new core calls back to confirm
 * it has joined. Scope is single-core: tokens are stored in a
 * local JSON file on the issuing core's filesystem, the same machine that
 * already holds the cluster CA private key (see ClusterCA.ts). No need to
 * put them in PlatformDB: they're never verified anywhere else.
 *
 * Storage file format:
 *   {
 *     "version": 1,
 *     "tokens": {
 *       "<sha256(raw-token), hex>": {
 *         "coreId":     "core-b",
 *         "issuedAt":   1713090000000,
 *         "expiresAt":  1713176400000,
 *         "consumedAt": null | 1713090900000,
 *         "consumerIp": null | "1.2.3.4",
 *         "certFingerprint": "AA:BB:..."   (node cert shipped with the token)
 *       },
 *       ...
 *     }
 *   }
 *
 * Writes are atomic (write to tmp + rename). Each operation is a synchronous
 * read-modify-write, so it is not interleaved within one process; across
 * processes on the same file (the CLI, the API workers serving the ack)
 * there is no lock: in practice the CLI runs once and exits before the
 * new core acks.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STORE_VERSION = 1;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
const RAW_TOKEN_BYTES = 32;

interface TokenEntry {
  coreId: string;
  issuedAt: number;
  expiresAt: number;
  consumedAt: number | null;
  consumerIp: string | null;
  certFingerprint?: string;
}

interface StoreData {
  version: number;
  tokens: Record<string, TokenEntry>;
}

class TokenStore {
  path: string;

  /**
   * @param opts.path - absolute path to the JSON file backing the store.
   */
  constructor ({ path: filePath }: { path: string }) {
    if (!filePath) throw new Error('TokenStore: path is required');
    this.path = filePath;
  }

  /**
   * Mint a new one-time join token for a specific core. Only its SHA-256
   * hash is stored; the raw token is returned (with its core id, issue and
   * expiry times) and cannot be read back later.
   *
   * @param opts.coreId
   * @param [opts.ttlMs=24h]
   * @param [opts.certFingerprint] - SHA-256 fingerprint of the node cert
   *   shipped with this token; the ack must present the same one
   * @param [opts.now=Date.now()] - injectable for testing
   */
  mint ({ coreId, ttlMs = DEFAULT_TTL_MS, certFingerprint, now = Date.now() }: { coreId: string; ttlMs?: number; certFingerprint?: string; now?: number }) {
    if (!coreId) throw new Error('TokenStore.mint: coreId is required');
    if (!(Number.isInteger(ttlMs) && ttlMs > 0)) {
      throw new Error('TokenStore.mint: ttlMs must be a positive integer');
    }
    const raw = crypto.randomBytes(RAW_TOKEN_BYTES).toString('base64url');
    const hash = sha256(raw);
    const entry: TokenEntry = {
      coreId,
      issuedAt: now,
      expiresAt: now + ttlMs,
      consumedAt: null,
      consumerIp: null
    };
    if (certFingerprint != null) entry.certFingerprint = certFingerprint;
    const store = this._load();
    store.tokens[hash] = entry;
    this._save(store);
    return { token: raw, coreId, issuedAt: entry.issuedAt, expiresAt: entry.expiresAt };
  }

  /**
   * Verify a raw token. Does NOT consume it. Useful for dry-run checks or
   * for the ack endpoint's early-reject path.
   *
   * @param [opts]
   * @param [opts.now=Date.now()]
   */
  verify (rawToken: string, { now = Date.now() }: { now?: number } = {}) {
    if (typeof rawToken !== 'string' || rawToken.length === 0) {
      return { ok: false, reason: 'invalid-format' };
    }
    const store = this._load();
    const entry = store.tokens[sha256(rawToken)];
    if (entry == null) return { ok: false, reason: 'unknown' };
    if (entry.consumedAt != null) return { ok: false, reason: 'already-consumed' };
    if (entry.expiresAt <= now) return { ok: false, reason: 'expired' };
    if (entry.certFingerprint != null) {
      return { ok: true, coreId: entry.coreId, certFingerprint: entry.certFingerprint };
    }
    return { ok: true, coreId: entry.coreId };
  }

  /**
   * Consume a raw token (one synchronous read-modify-write, see the module
   * comment). Returns ok:true only if the token was valid AND had not been
   * consumed before. Any later call with the same token returns ok:false.
   *
   * @param [opts]
   * @param [opts.consumerIp=null] - recorded for audit
   * @param [opts.now=Date.now()]
   */
  consume (rawToken: string, { consumerIp = null, now = Date.now() }: { consumerIp?: string | null; now?: number } = {}) {
    if (typeof rawToken !== 'string' || rawToken.length === 0) {
      return { ok: false, reason: 'invalid-format' };
    }
    const store = this._load();
    const hash = sha256(rawToken);
    const entry = store.tokens[hash];
    if (entry == null) return { ok: false, reason: 'unknown' };
    if (entry.consumedAt != null) return { ok: false, reason: 'already-consumed' };
    if (entry.expiresAt <= now) return { ok: false, reason: 'expired' };
    entry.consumedAt = now;
    entry.consumerIp = consumerIp;
    this._save(store);
    return { ok: true, coreId: entry.coreId };
  }

  /**
   * List tokens that have not been consumed and have not expired.
   * Does NOT return raw tokens (we only store hashes): only metadata.
   *
   * @param [opts]
   * @param [opts.now=Date.now()]
   */
  listActive ({ now = Date.now() }: { now?: number } = {}) {
    const store: StoreData = this._load();
    return Object.values(store.tokens)
      .filter(e => e.consumedAt == null && e.expiresAt > now)
      .map(({ coreId, issuedAt, expiresAt }) => ({ coreId, issuedAt, expiresAt }));
  }

  /**
   * Revoke (remove) every unconsumed token of a given core, expired ones
   * included. Returns the number of tokens revoked.
   */
  revokeByCoreId (coreId: string) {
    if (!coreId) throw new Error('TokenStore.revokeByCoreId: coreId is required');
    const store = this._load();
    let count = 0;
    for (const hash of Object.keys(store.tokens)) {
      const e = store.tokens[hash];
      if (e.coreId === coreId && e.consumedAt == null) {
        delete store.tokens[hash];
        count++;
      }
    }
    if (count > 0) this._save(store);
    return count;
  }

  /**
   * Revoke one raw token if it has not been consumed. Returns true when an
   * entry was removed.
   */
  revoke (rawToken: string): boolean {
    if (typeof rawToken !== 'string' || rawToken.length === 0) return false;
    const store = this._load();
    const hash = sha256(rawToken);
    const entry = store.tokens[hash];
    if (entry == null || entry.consumedAt != null) return false;
    delete store.tokens[hash];
    this._save(store);
    return true;
  }

  /**
   * Drop expired or consumed tokens older than `retainMs` from the store.
   * Returns the number of entries removed. Purely housekeeping; a stale
   * consumed entry is harmless (it stays rejected).
   *
   * @param [opts]
   * @param [opts.retainMs=7 days] - how long to keep consumed/expired entries for audit
   * @param [opts.now=Date.now()]
   */
  purge ({ retainMs = 7 * 24 * 60 * 60 * 1000, now = Date.now() }: { retainMs?: number; now?: number } = {}) {
    const store = this._load();
    let count = 0;
    for (const hash of Object.keys(store.tokens)) {
      const e = store.tokens[hash];
      const cutoff = (e.consumedAt ?? e.expiresAt) + retainMs;
      if (cutoff <= now) {
        delete store.tokens[hash];
        count++;
      }
    }
    if (count > 0) this._save(store);
    return count;
  }

  // --- private helpers ---

  _load (): StoreData {
    if (!fs.existsSync(this.path)) {
      return { version: STORE_VERSION, tokens: {} };
    }
    const raw = fs.readFileSync(this.path, 'utf8');
    let parsed: StoreData;
    try { parsed = JSON.parse(raw); } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`TokenStore: cannot parse ${this.path}: ${message}`);
    }
    if (parsed.version !== STORE_VERSION) {
      throw new Error(`TokenStore: unsupported version ${parsed.version} (expected ${STORE_VERSION})`);
    }
    if (parsed.tokens == null || typeof parsed.tokens !== 'object') {
      throw new Error(`TokenStore: malformed tokens field in ${this.path}`);
    }
    return parsed;
  }

  _save (store: StoreData) {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = this.path + '.tmp-' + process.pid + '-' + Date.now();
    // Exclusive create: never write through an entry already at the temp path
    // (a link planted in a directory another user can write to).
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(store, null, 2));
      // The issuing CLI may run as root (e.g. `docker exec` into a container
      // whose server runs as an unprivileged user): hand the file to the owner
      // of its directory, so the server can still consume the token.
      if (process.getuid?.() === 0) {
        const dirStat = fs.statSync(path.dirname(this.path));
        if (dirStat.uid !== 0) fs.fchownSync(fd, dirStat.uid, dirStat.gid);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.path);
  }
}

function sha256 (s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export default TokenStore;
export { TokenStore };
