/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: the successful client-secret checks of this process, so a client
 * presenting the same secret again within `oauth:clientSecretCacheSeconds`
 * costs no bcrypt comparison (and no password-check slot).
 *
 * - Only a SUCCESS is kept. A wrong secret is never answered from here: it
 *   always runs bcrypt (no negative cache, the guessing cost is unchanged).
 * - The key is an HMAC-SHA256, under a key drawn at random when the process
 *   starts (never stored, never logged), of the client id, the stored bcrypt
 *   hash the secret was checked against and the presented secret. No secret
 *   and no reversible value is kept.
 * - Validity follows the client row as read at each request: a rotation
 *   changes the stored hash, so the old entry is never looked up again; a
 *   revoked or deleted client has no row and is refused before; a suspended
 *   one is refused by its status, which is not cached. Nothing to send
 *   between workers or cores.
 * - An entry lives a fixed time from its check (not sliding), at most
 *   `MAX_CLIENT_SECRET_CACHE_ENTRIES`, the oldest dropped first.
 * - Per process: each cluster worker has its own entries and key.
 */

import crypto from 'node:crypto';

/** Default lifetime of an entry, in seconds. */
export const DEFAULT_CLIENT_SECRET_CACHE_SECONDS = 300;
/** Longest lifetime accepted by the configuration, in seconds. */
export const MAX_CLIENT_SECRET_CACHE_SECONDS = 3600;
/** Most entries kept per process. */
export const MAX_CLIENT_SECRET_CACHE_ENTRIES = 1000;

const processKey: Buffer = crypto.randomBytes(32);
let ttlMs: number = DEFAULT_CLIENT_SECRET_CACHE_SECONDS * 1000;
const maxEntries: number = MAX_CLIENT_SECRET_CACHE_ENTRIES;
/** Key → end of validity (ms since epoch); Map order is insertion order. */
const entries = new Map<string, number>();
let hits = 0;
let misses = 0;

/**
 * The value of `oauth:clientSecretCacheSeconds` as a number of seconds, or
 * null when it is not usable: an integer from 0 (off) to
 * `MAX_CLIENT_SECRET_CACHE_SECONDS` (a string of digits counts, as from an
 * environment variable). Absent: the default.
 */
export function parseClientSecretCacheSeconds (value: unknown): number | null {
  if (value == null) return DEFAULT_CLIENT_SECRET_CACHE_SECONDS;
  const n = typeof value === 'string' && /^\s*[0-9]+\s*$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_CLIENT_SECRET_CACHE_SECONDS) return null;
  return n;
}

/** The configuration problem of `oauth:clientSecretCacheSeconds`, or null. */
export function clientSecretCacheProblem (value: unknown): string | null {
  if (parseClientSecretCacheSeconds(value) != null) return null;
  return 'oauth.clientSecretCacheSeconds must be an integer number of seconds from 0 (off) to ' +
    MAX_CLIENT_SECRET_CACHE_SECONDS + ', got ' + JSON.stringify(value);
}

/**
 * Set the lifetime of the entries (seconds, 0 turns the cache off and
 * empties it). Throws on a value the configuration check refuses.
 */
export function configureClientSecretCache (seconds: unknown): void {
  const parsed = parseClientSecretCacheSeconds(seconds);
  if (parsed == null) throw new Error(clientSecretCacheProblem(seconds) as string);
  ttlMs = parsed * 1000;
  if (ttlMs === 0) entries.clear();
}

function cacheKey (clientId: string, storedHash: string, presented: string): string {
  const mac = crypto.createHmac('sha256', processKey);
  for (const part of [clientId, storedHash]) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    mac.update(length);
    mac.update(bytes);
  }
  mac.update(Buffer.from(presented, 'utf8'));
  return mac.digest('hex');
}

/**
 * Whether `presented` was checked successfully against one of `storedHashes`
 * (the hashes the caller holds valid now) for `clientId`, within its entry's
 * lifetime. Counts one hit or one miss.
 */
export function cachedSecretCheck (clientId: string, storedHashes: string[], presented: string, now: number): boolean {
  if (ttlMs <= 0) return false;
  for (const storedHash of storedHashes) {
    const key = cacheKey(clientId, storedHash, presented);
    const until = entries.get(key);
    if (until == null) continue;
    if (now < until) {
      hits++;
      return true;
    }
    entries.delete(key);
  }
  misses++;
  return false;
}

/**
 * Remember a successful check of `presented` against `storedHash`, for the
 * configured lifetime and never past `notAfter` (ms, the end of a rotation
 * window).
 */
export function rememberSecretCheck (clientId: string, storedHash: string, presented: string, now: number, notAfter?: number): void {
  if (ttlMs <= 0) return;
  const until = Math.min(now + ttlMs, notAfter ?? Number.POSITIVE_INFINITY);
  if (!(until > now)) return;
  const key = cacheKey(clientId, storedHash, presented);
  entries.delete(key);
  entries.set(key, until);
  while (entries.size > maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest == null) break;
    entries.delete(oldest);
  }
}

/** Counts only, never a key or a secret (tests and diagnostics). */
export function clientSecretCacheStats (): { entries: number; hits: number; misses: number; ttlSeconds: number; maxEntries: number } {
  return { entries: entries.size, hits, misses, ttlSeconds: ttlMs / 1000, maxEntries };
}

/** Tests: empty the cache, zero the counts, back to the defaults. */
export function _resetClientSecretCacheForTests (): void {
  entries.clear();
  hits = 0;
  misses = 0;
  ttlMs = DEFAULT_CLIENT_SECRET_CACHE_SECONDS * 1000;
}
