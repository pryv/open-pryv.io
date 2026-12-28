/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { withFileLock, writeFileAtomic } from './fileLock.ts';
import { newJoinToken, deriveTokenKeys, isTokenId } from './JoinGrant.ts';
const require = createRequire(import.meta.url);
/**
 * One-time join-token lifecycle.
 *
 * Tokens are minted by the bootstrap CLI on the issuing core (the CA holder)
 * and used by that same core's join route (`mintJoin` / `consumeJoin`, the
 * token of a version 8 bundle) or, for a bundle of the earlier form, its ack
 * route (`mint` / `consume`). Scope is single-core: tokens are stored in a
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
 *       "id:<tokenId>": {                  (a join by certificate request, `mintJoin`)
 *         "kind": "join" | "reissue", "coreId", "issuedAt", "expiresAt", "consumedAt", "consumerIp",
 *         "macKey", "sealKey",             (base64, derived from the token's secret, see JoinGrant.ts)
 *         "san": { "ip", "hostname" },     (names of the certificate, fixed at issuance)
 *         "requestHash": null | "<hex>",   (the request that used the token)
 *         "answers": 0,                    (answers given to that request: first + retries)
 *         "closedAt": <epoch ms>           (only once closed by `closeByCoreId`: keys blanked, answers nothing)
 *       },
 *       ...
 *     }
 *   }
 *
 * A join entry holds keys equivalent to its token: the file stays 0600 on
 * the CA holder, which already holds the CA key and every platform secret.
 * A release that predates join entries never matches their keys (it hashes
 * the raw token), so it keeps reading the file.
 *
 * Writes are atomic (write to tmp + rename). Each operation that writes is a
 * synchronous read-modify-write, so it is not interleaved within one
 * process; across processes on the same file (the CLI, the API workers
 * serving the ack) it runs under an exclusive lock file (`<path>.lock`), so
 * two acks with one token in two workers consume it once. A lock older than
 * `staleLockMs` (its holder died mid-write) is broken.
 */

const fs = require('node:fs');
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

/**
 * An entry of a join by certificate request (key `id:<tokenId>`). Kind
 * `join`: a version 8 bundle's token (the answer carries the certificate and
 * the platform secrets). Kind `reissue`: a token of `bin/bootstrap.js
 * reissue-cert`, for a core already joined whose certificate cannot be
 * renewed (the answer carries a certificate only).
 */
export interface JoinTokenEntry extends TokenEntry {
  kind: JoinTokenKind;
  /** base64 of the token's MAC key (`JoinGrant.deriveTokenKeys`). */
  macKey: string;
  /** base64 of the token's seal key. */
  sealKey: string;
  /** The names the certificate will carry, fixed at issuance. */
  san: { ip: string | null; hostname: string | null };
  /** Hash of the request that used the token (`JoinGrant.requestHash`), set at consumption. */
  requestHash: string | null;
  /** How many answers were given for that request (the first, then the joining core's retries). */
  answers: number;
  /**
   * Set by `closeByCoreId` (`bin/bootstrap.js remove-core`) on a used entry:
   * the token answers nothing any more, not even its own request again, and
   * its keys are blanked. Absent on an entry never closed.
   */
  closedAt?: number | null;
}

export type JoinTokenKind = 'join' | 'reissue';

/** Whether a store entry is a join entry (of either kind). */
function isJoinEntry (entry: TokenEntry | undefined): entry is JoinTokenEntry {
  const kind = (entry as { kind?: unknown } | undefined)?.kind;
  return kind === 'join' || kind === 'reissue';
}

export type JoinConsumeResult =
  | { ok: true; replay: boolean }
  | { ok: false; reason: 'unknown' | 'expired' | 'already-consumed' | 'answer-limit' | 'closed' };

/** Whether a join entry was closed (`closeByCoreId`): it answers nothing, whatever its keys. */
function isClosedJoin (entry: JoinTokenEntry): boolean {
  return entry.closedAt != null || entry.macKey === '' || entry.sealKey === '';
}

/** Key of a join entry in the store; a hash key (64 hex characters) never starts so. */
const JOIN_KEY_PREFIX = 'id:';
/** A used join token answers the same request again for this long (a lost answer retried). */
const JOIN_REPLAY_WINDOW_MS = 10 * 60 * 1000;
/** Answers to one request: the first and three retries. */
const JOIN_MAX_ANSWERS = 4;

interface StoreData {
  version: number;
  tokens: Record<string, TokenEntry>;
}

class TokenStore {
  path: string;
  lockTimeoutMs: number;
  staleLockMs: number;

  /**
   * @param opts.path - absolute path to the JSON file backing the store.
   * @param [opts.lockTimeoutMs=5000] - how long a write waits for the lock
   *   held by another process before it throws
   * @param [opts.staleLockMs=30000] - age after which a lock is broken
   */
  constructor ({ path: filePath, lockTimeoutMs = 5000, staleLockMs = 30000 }: { path: string; lockTimeoutMs?: number; staleLockMs?: number }) {
    if (!filePath) throw new Error('TokenStore: path is required');
    this.path = filePath;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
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
    this._locked(() => {
      const store = this._load();
      store.tokens[hash] = entry;
      this._save(store);
    });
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
   * Consume a raw token (one synchronous read-modify-write under the lock,
   * see the module comment). Returns ok:true only if the token was valid AND
   * had not been consumed before. Any later call with the same token, from
   * any process, returns ok:false.
   *
   * @param [opts]
   * @param [opts.consumerIp=null] - recorded for audit
   * @param [opts.now=Date.now()]
   */
  consume (rawToken: string, { consumerIp = null, now = Date.now() }: { consumerIp?: string | null; now?: number } = {}) {
    if (typeof rawToken !== 'string' || rawToken.length === 0) {
      return { ok: false, reason: 'invalid-format' };
    }
    return this._locked(() => {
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
    });
  }

  /**
   * Mint a token for a join by certificate request. Stored under
   * `id:<tokenId>` with the token's MAC and seal keys (never the secret) and
   * the names its certificate will carry. Returns the token
   * (`<tokenId>.<secret>`, for the bundle only) with its id and times.
   *
   * @param opts.coreId
   * @param [opts.san] - `{ ip, hostname }` of the certificate
   * @param [opts.ttlMs=24h]
   * @param [opts.kind='join'] - `reissue` for a certificate only (see `JoinTokenEntry`)
   * @param [opts.now=Date.now()]
   */
  mintJoin ({ coreId, san = { ip: null, hostname: null }, ttlMs = DEFAULT_TTL_MS, kind = 'join', now = Date.now() }: { coreId: string; san?: { ip?: string | null; hostname?: string | null }; ttlMs?: number; kind?: JoinTokenKind; now?: number }) {
    if (!coreId) throw new Error('TokenStore.mintJoin: coreId is required');
    if (kind !== 'join' && kind !== 'reissue') throw new Error('TokenStore.mintJoin: kind must be join or reissue');
    if (!(Number.isInteger(ttlMs) && ttlMs > 0)) {
      throw new Error('TokenStore.mintJoin: ttlMs must be a positive integer');
    }
    const { tokenId, secret, token } = newJoinToken();
    const { macKey, sealKey } = deriveTokenKeys(tokenId, secret);
    const entry: JoinTokenEntry = {
      kind,
      coreId,
      issuedAt: now,
      expiresAt: now + ttlMs,
      consumedAt: null,
      consumerIp: null,
      macKey: macKey.toString('base64'),
      sealKey: sealKey.toString('base64'),
      san: { ip: san.ip ?? null, hostname: san.hostname ?? null },
      requestHash: null,
      answers: 0
    };
    this._locked(() => {
      const store = this._load();
      store.tokens[JOIN_KEY_PREFIX + tokenId] = entry;
      this._save(store);
    });
    return { token, tokenId, coreId, issuedAt: entry.issuedAt, expiresAt: entry.expiresAt };
  }

  /** The join entry of `tokenId` (consumed or expired included), or null. Reads only. */
  getJoin (tokenId: string): JoinTokenEntry | null {
    if (!isTokenId(tokenId)) return null;
    const entry = this._load().tokens[JOIN_KEY_PREFIX + tokenId];
    return isJoinEntry(entry) ? entry : null;
  }

  /**
   * Use a join token for the request `requestHash`, under the lock. A token
   * not used yet is consumed (time, address and request recorded). A token
   * already used answers again only the same request, within 10 minutes of
   * its use and at most four answers in all (the joining core retrying a
   * lost answer): `replay: true`. Anything else is refused.
   *
   * @param tokenId
   * @param opts.requestHash
   * @param [opts.consumerIp=null]
   * @param [opts.now=Date.now()]
   */
  consumeJoin (tokenId: string, { requestHash, consumerIp = null, now = Date.now() }: { requestHash: string; consumerIp?: string | null; now?: number }): JoinConsumeResult {
    if (!isTokenId(tokenId)) return { ok: false, reason: 'unknown' };
    if (typeof requestHash !== 'string' || requestHash.length === 0) throw new Error('TokenStore.consumeJoin: requestHash is required');
    return this._locked((): JoinConsumeResult => {
      const store = this._load();
      const entry = store.tokens[JOIN_KEY_PREFIX + tokenId];
      if (!isJoinEntry(entry)) return { ok: false, reason: 'unknown' };
      if (isClosedJoin(entry)) return { ok: false, reason: 'closed' };
      if (entry.expiresAt <= now) return { ok: false, reason: 'expired' };
      if (entry.consumedAt != null) {
        if (entry.requestHash !== requestHash || now - entry.consumedAt > JOIN_REPLAY_WINDOW_MS) {
          return { ok: false, reason: 'already-consumed' };
        }
        if (entry.answers >= JOIN_MAX_ANSWERS) return { ok: false, reason: 'answer-limit' };
        entry.answers += 1;
        this._save(store);
        return { ok: true, replay: true };
      }
      entry.consumedAt = now;
      entry.consumerIp = consumerIp;
      entry.requestHash = requestHash;
      entry.answers = 1;
      this._save(store);
      return { ok: true, replay: false };
    });
  }

  /**
   * Give back a use of `consumeJoin` whose answer was never given (signing
   * failed): the token is unused again, or its retry count back where it
   * was. Only for the same request. A first use is given back in full only
   * while it is the only answer counted: when a replay of the same request
   * was counted meanwhile (another worker, maybe answered already), only the
   * count goes down and the token stays used. Returns whether anything changed.
   * (For a core denied and added again, that case leaves the deny in place:
   * every later answer is a `join-replay`, refused, and the token is spent
   * without a certificate; safe, a new bundle is the way out.)
   */
  releaseJoin (tokenId: string, { requestHash, replay }: { requestHash: string; replay: boolean }): boolean {
    if (!isTokenId(tokenId)) return false;
    return this._locked(() => {
      const store = this._load();
      const entry = store.tokens[JOIN_KEY_PREFIX + tokenId];
      if (!isJoinEntry(entry) || entry.consumedAt == null || entry.requestHash !== requestHash) return false;
      // A closed entry stays closed (a core removed while its join was being answered).
      if (isClosedJoin(entry)) return false;
      if (replay || entry.answers > 1) {
        if (entry.answers <= 1) return false;
        entry.answers -= 1;
      } else {
        entry.consumedAt = null;
        entry.consumerIp = null;
        entry.requestHash = null;
        entry.answers = 0;
      }
      this._save(store);
      return true;
    });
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
    return this._locked(() => {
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
    });
  }

  /**
   * What the store holds for `coreId`, by kind: join tokens (`id:` entries,
   * version 8 bundles) and ack tokens (hash entries, bundles of the earlier
   * form), each unused (neither consumed nor expired), expired unused, or
   * used. A used entry is kept until `purge`. Reads only.
   *
   * @param [opts.now=Date.now()]
   */
  usageByCoreId (coreId: string, { now = Date.now() }: { now?: number } = {}) {
    if (!coreId) throw new Error('TokenStore.usageByCoreId: coreId is required');
    return usageOf(this._load(), coreId, now);
  }

  /**
   * `usageByCoreId` then `revokeByCoreId`, under one lock: a join landing
   * between the two cannot be reported as unused. Returns the usage before
   * revoking and the number of tokens revoked.
   *
   * @param [opts.now=Date.now()]
   */
  revokeByCoreIdWithUsage (coreId: string, { now = Date.now() }: { now?: number } = {}) {
    if (!coreId) throw new Error('TokenStore.revokeByCoreIdWithUsage: coreId is required');
    return this._locked(() => {
      const store = this._load();
      const usage = usageOf(store, coreId, now);
      let count = 0;
      for (const key of Object.keys(store.tokens)) {
        const e = store.tokens[key];
        if (e.coreId === coreId && e.consumedAt == null) {
          delete store.tokens[key];
          count++;
        }
      }
      if (count > 0) this._save(store);
      return { usage, count };
    });
  }

  /**
   * For a core removed from the cluster (`bin/bootstrap.js remove-core`),
   * under one lock: revoke its unused tokens (as `revokeByCoreId`, expired
   * ones included) and close its used join entries: `closedAt` set, the
   * answer count at its cap and the derived keys blanked, so the request that
   * used a token is never answered again (no retry of a lost answer, no
   * replay). A used entry is kept (`revoke-token` still reports it used)
   * until `purge` drops it, 7 days after its use; its id then answers as an
   * unknown token, the same refusal.
   * Returns the usage before, the number revoked, the number of entries
   * closed now and of those closed before.
   *
   * @param [opts.now=Date.now()]
   */
  closeByCoreId (coreId: string, { now = Date.now() }: { now?: number } = {}) {
    if (!coreId) throw new Error('TokenStore.closeByCoreId: coreId is required');
    return this._locked(() => {
      const store = this._load();
      const usage = usageOf(store, coreId, now);
      let revoked = 0;
      let closed = 0;
      let alreadyClosed = 0;
      for (const key of Object.keys(store.tokens)) {
        const e = store.tokens[key];
        if (e.coreId !== coreId) continue;
        if (e.consumedAt == null) {
          delete store.tokens[key];
          revoked++;
        } else if (isJoinEntry(e)) {
          if (isClosedJoin(e)) {
            alreadyClosed++;
            continue;
          }
          e.closedAt = now;
          e.answers = JOIN_MAX_ANSWERS;
          e.macKey = '';
          e.sealKey = '';
          closed++;
        }
      }
      if (revoked + closed > 0) this._save(store);
      return { usage, revoked, closed, alreadyClosed };
    });
  }

  /**
   * Revoke one join token (by its id) if it has not been used. Returns true
   * when an entry was removed.
   */
  revokeJoin (tokenId: string): boolean {
    if (!isTokenId(tokenId)) return false;
    return this._locked(() => {
      const store = this._load();
      const entry = store.tokens[JOIN_KEY_PREFIX + tokenId];
      if (entry == null || entry.consumedAt != null) return false;
      delete store.tokens[JOIN_KEY_PREFIX + tokenId];
      this._save(store);
      return true;
    });
  }

  /**
   * Revoke one raw token if it has not been consumed. Returns true when an
   * entry was removed.
   */
  revoke (rawToken: string): boolean {
    if (typeof rawToken !== 'string' || rawToken.length === 0) return false;
    return this._locked(() => {
      const store = this._load();
      const hash = sha256(rawToken);
      const entry = store.tokens[hash];
      if (entry == null || entry.consumedAt != null) return false;
      delete store.tokens[hash];
      this._save(store);
      return true;
    });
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
    return this._locked(() => {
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
    });
  }

  // --- private helpers ---

  /**
   * Runs `work` (synchronous) holding the lock file. Exclusive create: an
   * entry already at the lock path is another holder's, never written
   * through. Throws when the lock stays held past `lockTimeoutMs`.
   */
  _locked<T> (work: () => T): T {
    return withFileLock(this.path, { lockTimeoutMs: this.lockTimeoutMs, staleLockMs: this.staleLockMs, label: 'TokenStore' }, work);
  }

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
    // The issuing CLI may run as root: writeFileAtomic hands the file to the
    // owner of its directory, so the server can still consume the token.
    writeFileAtomic(this.path, JSON.stringify(store, null, 2));
  }
}

/** What `store` holds for `coreId`, by kind and state (see `usageByCoreId`). */
function usageOf (store: StoreData, coreId: string, now: number) {
  const out = {
    join: { unused: 0, expired: 0, used: 0 },
    ack: { unused: 0, expired: 0, used: 0 }
  };
  for (const [key, e] of Object.entries(store.tokens)) {
    if (e.coreId !== coreId) continue;
    const kind = key.startsWith(JOIN_KEY_PREFIX) ? out.join : out.ack;
    if (e.consumedAt != null) kind.used++;
    else if (e.expiresAt <= now) kind.expired++;
    else kind.unused++;
  }
  return out;
}

function sha256 (s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export default TokenStore;
export { TokenStore, isClosedJoin };
