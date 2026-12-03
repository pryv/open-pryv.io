/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Optional quotas of one account (`limits.account.*`, 0 = none): events held,
 * bytes of attached files, app and shared accesses held. Past one, the API
 * methods that create (events.create, adding a file, accesses.create) answer
 * 403 quota-exceeded; nothing else checks them, and what the platform writes
 * itself (storage-direct) never passes here.
 *
 * Soft limits: a figure is counted in the storage, then trusted for a minute
 * (a few seconds once near the quota) and moved by what this worker creates.
 * Creates running at once, or on several workers within that time, can leave
 * an account slightly above. No figure is read while no quota is set.
 *
 * When a figure cannot be counted the creation fails: a caller able to make
 * the count fail must not get past the quota.
 */

import { getLogger } from '@pryv/boiler';
import { APIError, factory as errors } from 'errors';
import { getMall, storeDataUtils } from 'mall';
import { NS_INBOX, ET_REVOKE, ET_REFUSE, ET_INVALIDATE_LINK, ET_MEMBER_REVOKE, isCmcStreamId } from 'cmc';
import { getStorageLayer } from 'storage';
import { MARKER_KEY as PLATFORM_ACCESS_KEY } from 'business/src/accesses/platformAccess.ts';
import { readAccountLimits } from 'business/src/limits/accountLimits.ts';
import type { AccountLimits } from 'business/src/limits/accountLimits.ts';
import { jsonBytesOver } from './accountLimits.ts';

type QuotaKind = 'events' | 'attachmentBytes' | 'accesses';
type Demand = Partial<Record<QuotaKind, number>>;
type Figure = { value: number; at: number; limit: number };
/** What the account holds, counted in the storage (may stop at `limit` + 1). */
type CountFn = (userId: string, kind: QuotaKind, limit: number) => Promise<number>;

const QUOTA_KINDS: readonly QuotaKind[] = Object.freeze(['events', 'attachmentBytes', 'accesses'] as const);
const QUOTA_LIMIT: Readonly<Record<QuotaKind, 'maxEvents' | 'maxAttachmentBytes' | 'maxAccesses'>> = Object.freeze({
  events: 'maxEvents',
  attachmentBytes: 'maxAttachmentBytes',
  accesses: 'maxAccesses'
});

const TRUST_MS = 60 * 1000;
/** Near the quota (the last tenth, or the last thousand), and before a refusal. */
const TRUST_NEAR_MS = 5 * 1000;
const NEAR_SHARE = 0.1;
const NEAR_COUNT = 1000;
const MAX_ACCOUNTS = 5000;

/** The figures of the accounts this worker serves, counted when needed. */
class UsageCache {
  readonly #count: CountFn;
  readonly #maxAccounts: number;
  readonly #accounts: Map<string, Map<QuotaKind, Figure>> = new Map();
  readonly #counting: Map<string, Promise<Figure>> = new Map();
  now: () => number;

  constructor (count: CountFn, options: { now?: () => number; maxAccounts?: number } = {}) {
    this.#count = count;
    this.now = options.now ?? Date.now;
    this.#maxAccounts = options.maxAccounts ?? MAX_ACCOUNTS;
  }

  /** Whether the account may hold `add` more under `limit`. */
  async allows (userId: string, kind: QuotaKind, limit: number, add: number): Promise<boolean> {
    let figure = await this.#figure(userId, kind, limit);
    if (figure.value + add > limit && this.now() - figure.at >= TRUST_NEAR_MS) figure = await this.#recount(userId, kind, limit);
    return figure.value + add <= limit;
  }

  /** What the account holds, counted up to one above `limit`. */
  async used (userId: string, kind: QuotaKind, limit: number): Promise<number> {
    return (await this.#figure(userId, kind, limit)).value;
  }

  /** This worker created something: moves the figure, if there is one. */
  added (userId: string, kind: QuotaKind, add: number): void {
    const figure = this.#accounts.get(userId)?.get(kind);
    if (figure != null) figure.value += add;
  }

  async #figure (userId: string, kind: QuotaKind, limit: number): Promise<Figure> {
    const figure = this.#accounts.get(userId)?.get(kind);
    if (figure != null && figure.limit === limit) {
      const near = limit - figure.value <= Math.max(limit * NEAR_SHARE, NEAR_COUNT);
      if (this.now() - figure.at < (near ? TRUST_NEAR_MS : TRUST_MS)) {
        this.#touch(userId);
        return figure;
      }
    }
    return await this.#recount(userId, kind, limit);
  }

  /** One count at a time per account and figure: the callers share it. */
  #recount (userId: string, kind: QuotaKind, limit: number): Promise<Figure> {
    const key = `${kind} ${limit} ${userId}`;
    const running = this.#counting.get(key);
    if (running != null) return running;
    const at = this.now();
    const counted = this.#count(userId, kind, limit).then((value) => {
      const figure = { value, at, limit };
      this.#touch(userId).set(kind, figure);
      return figure;
    }).finally(() => { this.#counting.delete(key); });
    this.#counting.set(key, counted);
    return counted;
  }

  /** The account's figures, made the most recently used ones. */
  #touch (userId: string): Map<QuotaKind, Figure> {
    const figures = this.#accounts.get(userId) ?? new Map<QuotaKind, Figure>();
    this.#accounts.delete(userId);
    this.#accounts.set(userId, figures);
    if (this.#accounts.size > this.#maxAccounts) {
      const oldest = this.#accounts.keys().next().value;
      if (oldest !== undefined) this.#accounts.delete(oldest);
    }
    return figures;
  }
}

async function countInStorage (userId: string, kind: QuotaKind, limit: number): Promise<number> {
  if (kind === 'accesses') {
    // The platform's own accesses are not the account's to count nor to delete.
    const accesses = (await getStorageLayer()).accesses as unknown as { countHeld: (userId: string, max: number, exceptKey: string) => Promise<number> };
    return await accesses.countHeld(userId, limit, PLATFORM_ACCESS_KEY);
  }
  const mall = await getMall();
  const usage = await mall.localUsage(userId, kind === 'events' ? { maxEvents: limit } : { attachmentBytes: true });
  return (kind === 'events' ? usage.events : usage.attachmentBytes) ?? 0;
}

/** Shared by the methods of this worker. */
const usage = new UsageCache(countInStorage);

const LOG_INTERVAL_MS = 60 * 60 * 1000;
const refusalsLogged: Map<string, number> = new Map();

/** One line per account and quota, then at most one an hour. */
function logRefusal (userId: string, kind: QuotaKind, limit: number): void {
  const key = kind + ' ' + userId;
  const now = Date.now();
  if (now - (refusalsLogged.get(key) ?? -Infinity) < LOG_INTERVAL_MS) return;
  if (refusalsLogged.size >= MAX_ACCOUNTS) refusalsLogged.clear();
  refusalsLogged.set(key, now);
  getLogger('account-quotas').info(`account ${userId} reached its quota "${kind}" (${limit}): creations are refused (logged at most once an hour)`);
}

/**
 * The error for creating what `demand` says; null when every quota set allows
 * it. Rejects never: a failed count is the error to answer.
 */
async function quotaRefusal (userId: string, limits: AccountLimits, demand: Demand): Promise<Error | null> {
  try {
    for (const kind of QUOTA_KINDS) {
      const add = demand[kind] ?? 0;
      const limit = limits[QUOTA_LIMIT[kind]];
      if (add <= 0 || limit <= 0) continue;
      if (await usage.allows(userId, kind, limit, add)) continue;
      logRefusal(userId, kind, limit);
      return errors.quotaExceeded(kind, limit);
    }
    return null;
  } catch (err: unknown) {
    return err instanceof APIError ? err : errors.unexpectedError(err);
  }
}

/** Says what was created, once it is. */
function quotaAdded (userId: string, demand: Demand): void {
  for (const kind of QUOTA_KINDS) if ((demand[kind] ?? 0) > 0) usage.added(userId, kind, demand[kind]!);
}

/** Whether an event on these streams is held in the account's local store, the one the quotas count. */
function isHeldLocally (streamIds: unknown): boolean {
  return Array.isArray(streamIds) && streamIds.some((id: unknown) =>
    typeof id === 'string' && storeDataUtils.parseStoreIdAndStoreItemId(id)[0] === storeDataUtils.LocalStoreId);
}

/** Event types that end something: a full account must still be able to withdraw. */
const ENDING_TYPES: ReadonlySet<string> = new Set([ET_REVOKE, ET_REFUSE, ET_INVALIDATE_LINK, ET_MEMBER_REVOKE]);
/** The content validators of those types check what they require and let other keys through. */
const ENDING_MAX_BYTES = 16 * 1024;

/**
 * Event creations the event quota does not refuse (they still count):
 *
 * - what a counterparty delivers to the account's inbox: a peer cannot know
 *   the quota, and a withdrawal refused here would leave a relationship open
 *   on one side only (the inbox accepts nothing else, the access and the type
 *   are checked by the consent plugin);
 * - the account ending a relationship, refusing an offer or closing an open
 *   link: a small event on a consent stream.
 *
 * Expects canonical stream ids.
 */
function passesEventQuota (event: { type?: unknown; streamIds?: unknown; content?: unknown; clientData?: unknown; description?: unknown }): boolean {
  const streamIds = event.streamIds;
  if (!Array.isArray(streamIds) || streamIds.length === 0) return false;
  if (streamIds.every((id) => id === NS_INBOX)) return true;
  return typeof event.type === 'string' && ENDING_TYPES.has(event.type) &&
    streamIds.every((id) => isCmcStreamId(id)) &&
    !jsonBytesOver([event.content, event.clientData, event.description], ENDING_MAX_BYTES);
}

/**
 * Limit and use of each quota set, for the account holder; null when none is.
 * `used` is a trusted figure, counted up to one above the limit.
 */
async function accountQuotasView (userId: string, limits: AccountLimits): Promise<Partial<Record<QuotaKind, { limit: number; used: number }>> | null> {
  const view: Partial<Record<QuotaKind, { limit: number; used: number }>> = {};
  for (const kind of QUOTA_KINDS) {
    const limit = limits[QUOTA_LIMIT[kind]];
    if (limit > 0) view[kind] = { limit, used: await usage.used(userId, kind, limit) };
  }
  return Object.keys(view).length > 0 ? view : null;
}

/** The limits in force, as one line for the log. */
function describeAccountLimits (limits: AccountLimits): string {
  return Object.entries(limits).map(([name, value]) => `${name} ${value === 0 ? 'off' : value}`).join(', ');
}

export { UsageCache, QUOTA_KINDS, QUOTA_LIMIT, usage, readAccountLimits, quotaRefusal, quotaAdded, isHeldLocally, passesEventQuota, accountQuotasView, describeAccountLimits };
export type { QuotaKind, Demand };
