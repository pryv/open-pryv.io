/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createHash, createHmac } = require('node:crypto');
const errors = require('errors').factory;

/**
 * Limits on SMS sends, checked before every SMS the core sends (a login
 * challenge, an `mfa.challenge` re-send, an SMS `mfa.activate`), in both SMS
 * modes. Four budgets, each 0 to disable:
 *  - `minIntervalSeconds` between two sends on one MFA session;
 *  - `perUserPerHour` sends for one user, in a window opened by the first
 *    (keyed by the user id: a username change does not reset it, and the
 *    next holder of a released username does not inherit it);
 *  - `perCorePerHour` sends by this core, all users: the cap on SMS cost
 *    (toll fraud through many accounts and premium numbers), logged when hit;
 *  - `perDestinationPerDay` sends to one destination (phone), whoever the
 *    user and whichever the core, in a window opened by the first.
 * A send over a budget is refused with 429 too-many-attempts and its
 * `retryAfterSeconds`; nothing is sent.
 *
 * The session, user and core counters live in cluster_kv (shared by the API
 * workers of the core; a user lives on one core). The destination counter is
 * in the platform store, shared by all cores: a platform error refuses the
 * send (fail closed). The destination is keyed by a hash of the phone, never
 * the phone itself: a pseudonym (a phone number hash is reversible by
 * enumeration), so that a key listing does not hand over phone numbers; the
 * entries are short-lived (expired ones are swept).
 * A send counts once its budgets are reserved, even when the provider then
 * fails: a failing send still reached the provider.
 */

type SendLimits = {
  minIntervalSeconds: number;
  perUserPerHour: number;
  perCorePerHour: number;
  perDestinationPerDay: number;
};

const SEND_LIMIT_DEFAULTS: SendLimits = {
  minIntervalSeconds: 30,
  perUserPerHour: 5,
  perCorePerHour: 100,
  perDestinationPerDay: 10
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CAS_TRIES = 20;

interface KvLike {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown, opts?: { ttlMs?: number; ifEquals?: unknown }) => Promise<boolean>;
  delete: (key: string) => Promise<void>;
}

type Counter = { count: number; windowEndsAt: number };
/** The platform-wide counter (PlatformDB). */
interface SharedCounters {
  bumpWindowedCounter: (key: string, max: number, windowMs: number, now: number) => Promise<number | null>;
  releaseWindowedCounter: (key: string) => Promise<void>;
}
type Send = { sessionId: string; userId: string; destination: string };

function isCounter (v: unknown): v is Counter {
  return v != null && typeof v === 'object' &&
    typeof (v as Counter).count === 'number' && typeof (v as Counter).windowEndsAt === 'number';
}

/** The destination of an SMS enrolment: its phone, else its whole content. */
function smsDestination (content: Record<string, unknown> | null | undefined): string {
  const phone = content?.phone;
  if (typeof phone === 'string' && phone !== '') return phone;
  const sorted = Object.keys(content || {}).sort().map((k) => [k, (content as Record<string, unknown>)[k]]);
  return JSON.stringify(sorted);
}

const DESTINATION_KEY_PURPOSE = 'mfa-sms-destination-v1';

// Keyed with a purpose key of the platform key root when there is one (the
// same on every core): an unkeyed phone hash is reversed by enumerating
// numbers.
function destinationKeyPart (destination: string): string {
  let key: Buffer | null = null;
  let config: { get: (key: string) => unknown } | null = null;
  try { config = require('@pryv/boiler').getConfigSync(); } catch { config = null; }
  if (config != null) key = require('../keys/keyRoot.ts').purposeKey(config, DESTINATION_KEY_PURPOSE);
  if (key != null) {
    return createHmac('sha256', key).update('mfa-sms-destination:' + destination).digest('hex');
  }
  return createHash('sha256').update('mfa-sms-destination:' + destination).digest('hex');
}

function refusal (retryAt: number, now: number): Error {
  const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
  return errors.tooManyAttempts(retryAfterSeconds, {
    message: `Too many MFA SMS codes sent; retry in ${retryAfterSeconds} s.`,
    data: { retryAfterSeconds }
  });
}

class SmsSendLimiter {
  limits: SendLimits;
  kv: KvLike;
  namespace: string;
  sharedCounters: SharedCounters | null;
  coreLimitWarnedUntil: number;

  constructor (limits: SendLimits, opts: { kvClient?: KvLike; namespace?: string; sharedCounters?: SharedCounters | null } = {}) {
    this.limits = limits;
    this.kv = opts.kvClient || require('messages/src/cluster_kv.ts').clientFor();
    this.namespace = opts.namespace || 'mfa-sms-send/';
    // undefined: the platform store, resolved at the first send; null: none
    // (the destination budget then stays in cluster_kv, core-local)
    this.sharedCounters = opts.sharedCounters ?? null;
    this.resolveShared = opts.sharedCounters === undefined;
    this.coreLimitWarnedUntil = 0;
  }

  resolveShared: boolean;
  warnedNoShared = false;

  /** The platform store (shared by all cores), else the core's own cluster_kv. */
  shared (): SharedCounters | null {
    if (this.resolveShared && this.sharedCounters == null) {
      this.sharedCounters = require('storages').platformDB ?? null;
      if (this.sharedCounters == null && !this.warnedNoShared) {
        this.warnedNoShared = true;
        warn('SMS send limits: no platform store, the per-destination budget is counted on this core only');
      }
    }
    return this.sharedCounters;
  }

  /**
   * Reserve one send on every budget, or throw the 429 to surface (no budget
   * is left taken then).
   */
  async reserve ({ sessionId, userId, destination }: Send): Promise<void> {
    const now = Date.now();
    const sessionKey = this.namespace + 'session/' + sessionId;
    const intervalMs = this.limits.minIntervalSeconds * 1000;
    if (intervalMs > 0) {
      // Absent-only write: of two sends in flight on one session, one wins.
      const until = now + intervalMs;
      if (!await this.kv.set(sessionKey, { until }, { ttlMs: intervalMs, ifEquals: null })) {
        const held = await this.kv.get(sessionKey) as { until?: number } | null;
        throw refusal(typeof held?.until === 'number' ? held.until : until, now);
      }
    }
    const userKey = this.namespace + 'user/' + userId;
    const userRefused = await this.bump(userKey, this.limits.perUserPerHour, HOUR_MS, now);
    if (userRefused != null) {
      if (intervalMs > 0) await this.kv.delete(sessionKey);
      throw refusal(userRefused, now);
    }
    const coreKey = this.namespace + 'core';
    const coreRefused = await this.bump(coreKey, this.limits.perCorePerHour, HOUR_MS, now);
    if (coreRefused != null) {
      if (this.coreLimitWarnedUntil < now) {
        this.coreLimitWarnedUntil = coreRefused;
        warn(`SMS sends refused: this core reached sendLimits.perCorePerHour (${this.limits.perCorePerHour}) until ${new Date(coreRefused).toISOString()}. Check for abuse (many accounts or numbers) before raising it.`);
      }
      await this.release(userKey, this.limits.perUserPerHour);
      if (intervalMs > 0) await this.kv.delete(sessionKey);
      throw refusal(coreRefused, now);
    }
    const destinationKey = this.namespace + 'destination/' + destinationKeyPart(destination);
    let destinationRefused: number | null;
    try {
      destinationRefused = await this.bumpDestination(destinationKey, now);
    } catch (err) {
      // The shared budget cannot be checked: refuse rather than send uncounted.
      warn('SMS send refused: the per-destination budget could not be checked (platform store): ' + (err as Error).message);
      destinationRefused = now + 60_000;
    }
    if (destinationRefused != null) {
      await this.release(coreKey, this.limits.perCorePerHour);
      await this.release(userKey, this.limits.perUserPerHour);
      if (intervalMs > 0) await this.kv.delete(sessionKey);
      throw refusal(destinationRefused, now);
    }
  }

  /** The destination budget, in the platform store when there is one. */
  async bumpDestination (key: string, now: number): Promise<number | null> {
    const max = this.limits.perDestinationPerDay;
    if (!(max > 0)) return null;
    const shared = this.shared();
    if (shared == null) return await this.bump(key, max, DAY_MS, now);
    return await shared.bumpWindowedCounter(key, max, DAY_MS, now);
  }

  /**
   * Count one send on a windowed counter, compare-and-set so concurrent sends
   * each take their own slot. Answers null when counted, else when to retry.
   */
  async bump (key: string, max: number, windowMs: number, now: number): Promise<number | null> {
    if (!(max > 0)) return null;
    for (let tries = 0; tries < CAS_TRIES; tries++) {
      const row = await this.kv.get(key);
      const live = isCounter(row) && row.windowEndsAt > now ? row : null;
      if (live != null && live.count >= max) return live.windowEndsAt;
      const next: Counter = { count: (live?.count ?? 0) + 1, windowEndsAt: live?.windowEndsAt ?? now + windowMs };
      if (await this.kv.set(key, next, { ttlMs: Math.max(1, next.windowEndsAt - now), ifEquals: row ?? null })) return null;
    }
    // Kept losing to concurrent sends: refuse rather than send uncounted.
    return now + 1000;
  }

  /** Give back one slot taken by bump. Best effort. */
  async release (key: string, max: number): Promise<void> {
    if (!(max > 0)) return;
    for (let tries = 0; tries < CAS_TRIES; tries++) {
      const row = await this.kv.get(key);
      if (!isCounter(row) || row.count <= 0) return;
      const now = Date.now();
      const next: Counter = { count: row.count - 1, windowEndsAt: row.windowEndsAt };
      if (await this.kv.set(key, next, { ttlMs: Math.max(1, row.windowEndsAt - now), ifEquals: row })) return;
    }
  }
}

function warn (msg: string): void {
  try {
    require('@pryv/boiler').getLogger('mfa').warn(msg);
  } catch {
    console.warn('[mfa] ' + msg);
  }
}

export { SmsSendLimiter, SEND_LIMIT_DEFAULTS, smsDestination, destinationKeyPart, DESTINATION_KEY_PURPOSE };
export type { SendLimits };
