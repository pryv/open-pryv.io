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
 * Soft limits: a figure is counted in the storage, then trusted for a while
 * (see `UsageCache`) and moved by what this worker creates. An account can end
 * above by what is being processed at once, and by what the other workers
 * accept while a figure is trusted: one second near the byte quota, five near
 * the others; far from a quota, a worker counts again once it added a tenth of
 * the room there was. No figure is read while no quota is set.
 *
 * Not a bound on storage: updates always pass, and neither history versions
 * nor deletion records count.
 *
 * When a figure cannot be counted the creation fails: a caller able to make
 * the count fail must not get past the quota.
 */

import { getLogger } from '@pryv/boiler';
import { APIError, factory as errors } from 'errors';
import { getMall, storeDataUtils } from 'mall';
import { constants as cmcConstants, capability as cmcCapability } from 'cmc';
import { isDeepStrictEqual } from 'node:util';
import { getStorageLayer } from 'storage';
import { MARKER_KEY as PLATFORM_ACCESS_KEY } from 'business/src/accesses/platformAccess.ts';
import { SYSTEM_CREATED_BY } from 'business/src/accesses/refs.ts';
import { ACCOUNT_LIMIT_KEYS, readAccountLimits } from 'business/src/limits/accountLimits.ts';
import type { HeldExceptions } from 'storages/interfaces/_shared/types.ts';
import type { AccessesStorage } from 'storages/interfaces/baseStorage/AccessesStorage.ts';
import type { AccountLimits } from 'business/src/limits/accountLimits.ts';
import { jsonBytes, jsonBytesOver } from './accountLimits.ts';

const { NS_APPS, NS_INBOX, ET_REQUEST, ET_REVOKE, ET_REFUSE, ET_INVALIDATE_LINK, ET_BACK_CHANNEL, RELATIONSHIP_ROLES, capabilityIdFromResponsesStreamId } = cmcConstants;

type QuotaKind = 'events' | 'attachmentBytes' | 'accesses';
type Demand = Partial<Record<QuotaKind, number>>;
type Figure = { value: number; at: number; limit: number; room: number; added: number };
/** What the account holds, counted in the storage (may stop at `limit` + 1). */
type CountFn = (userId: string, kind: QuotaKind, limit: number) => Promise<number>;

const QUOTA_KINDS: readonly QuotaKind[] = Object.freeze(['events', 'attachmentBytes', 'accesses'] as const);
const QUOTA_LIMIT: Readonly<Record<QuotaKind, 'maxEvents' | 'maxAttachmentBytes' | 'maxAccesses'>> = Object.freeze({
  events: 'maxEvents',
  attachmentBytes: 'maxAttachmentBytes',
  accesses: 'maxAccesses'
});

/** How long a figure is trusted, far from the quota and near it (the last tenth, or the last thousand). */
const TRUST_MS: Readonly<Record<QuotaKind, number>> = Object.freeze({ events: 60 * 1000, attachmentBytes: 10 * 1000, accesses: 60 * 1000 });
const TRUST_NEAR_MS: Readonly<Record<QuotaKind, number>> = Object.freeze({ events: 5 * 1000, attachmentBytes: 1000, accesses: 5 * 1000 });
/** A refusal is answered from a figure this recent: a deletion frees room within it. */
const TRUST_REFUSAL_MS = 5 * 1000;
/** No figure is counted again before this, whatever was added. */
const MIN_RECOUNT_MS = 1000;
const NEAR_SHARE = 0.1;
/** Counted again once this worker would have added this share of the room there was at the count. */
const ADDED_SHARE = 0.1;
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

  /**
   * Whether the account may hold `add` more under `limit` (0: whether it is
   * not above it already). `fresh`: decided on a figure just counted.
   */
  async allows (userId: string, kind: QuotaKind, limit: number, add: number, fresh: boolean = false): Promise<boolean> {
    const known = this.#known(userId, kind, limit);
    const age = known == null ? Infinity : this.now() - known.at;
    const refused = known != null && known.value + add > limit;
    if (refused && age < TRUST_REFUSAL_MS && !fresh) return false;
    const figure = (known == null || refused || (fresh && age >= MIN_RECOUNT_MS) || !this.#trusted(known, kind, limit, add))
      ? await this.#recount(userId, kind, limit)
      : known;
    return figure.value + add <= limit;
  }

  /** What the account holds, counted up to one above `limit`. */
  async used (userId: string, kind: QuotaKind, limit: number): Promise<number> {
    const known = this.#known(userId, kind, limit);
    if (known != null && this.#trusted(known, kind, limit, 0)) return known.value;
    return (await this.#recount(userId, kind, limit)).value;
  }

  /** This worker created (or, negative, removed) something: moves the figure, if there is one. */
  added (userId: string, kind: QuotaKind, add: number): void {
    const figure = this.#accounts.get(userId)?.get(kind);
    if (figure == null) return;
    figure.value += add;
    figure.added += Math.max(0, add);
  }

  #known (userId: string, kind: QuotaKind, limit: number): Figure | null {
    const figure = this.#accounts.get(userId)?.get(kind);
    if (figure == null || figure.limit !== limit) return null;
    this.#touch(userId);
    return figure;
  }

  #trusted (figure: Figure, kind: QuotaKind, limit: number, add: number): boolean {
    const age = this.now() - figure.at;
    const near = limit - figure.value - add <= Math.max(limit * NEAR_SHARE, NEAR_COUNT);
    if (age >= (near ? TRUST_NEAR_MS : TRUST_MS)[kind]) return false;
    return age < MIN_RECOUNT_MS || near || figure.added + add <= figure.room * ADDED_SHARE;
  }

  /** One count at a time per account and figure: the callers share it. */
  #recount (userId: string, kind: QuotaKind, limit: number): Promise<Figure> {
    const key = `${kind} ${limit} ${userId}`;
    const running = this.#counting.get(key);
    if (running != null) return running;
    const at = this.now();
    const counted = this.#count(userId, kind, limit).then((value) => {
      const figure = { value, at, limit, room: Math.max(0, limit - value), added: 0 };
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

/**
 * Not counted: the platform's own accesses (not the account's to see nor to
 * delete) and OAuth sessions (short-lived, made at the client's pace; their
 * consent grant counts), which the server writes as `oauth:<clientId>`.
 */
const NOT_HELD: HeldExceptions = Object.freeze({
  clientDataKey: PLATFORM_ACCESS_KEY,
  serverApps: Object.freeze({ createdBy: SYSTEM_CREATED_BY, namePrefix: 'oauth:', unlessKey: 'cmc' })
});

async function countInStorage (userId: string, kind: QuotaKind, limit: number): Promise<number> {
  if (kind === 'accesses') {
    const accesses = (await getStorageLayer()).accesses as unknown as AccessesStorage;
    return await accesses.countHeld(userId, limit, NOT_HELD);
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
 * The error for creating what `demand` says (a kind it does not name is not
 * looked at, 0 only asks that the quota is not passed already); null when every
 * quota set allows it. Rejects never: a failed count is the error to answer.
 * `fresh`: decided on figures just counted, for a caller about to write
 * several things that only make sense together.
 */
async function quotaRefusal (userId: string, limits: AccountLimits, demand: Demand, options: { fresh?: boolean } = {}): Promise<Error | null> {
  try {
    for (const kind of QUOTA_KINDS) {
      const add = demand[kind];
      const limit = limits[QUOTA_LIMIT[kind]];
      if (add == null || limit <= 0) continue;
      if (await usage.allows(userId, kind, limit, add, options.fresh)) continue;
      logRefusal(userId, kind, limit);
      return errors.quotaExceeded(kind, limit);
    }
    return null;
  } catch (err: unknown) {
    return err instanceof APIError ? err : errors.unexpectedError(err);
  }
}

/** Says what was created (or, negative, removed), once it is. */
function quotaAdded (userId: string, demand: Demand): void {
  for (const kind of QUOTA_KINDS) if ((demand[kind] ?? 0) !== 0) usage.added(userId, kind, demand[kind]!);
}

/** Whether an event on these streams is held in the account's local store, the one the quotas count. */
function isHeldLocally (streamIds: unknown): boolean {
  return Array.isArray(streamIds) && streamIds.some((id: unknown) =>
    typeof id === 'string' && storeDataUtils.parseStoreIdAndStoreItemId(id)[0] === storeDataUtils.LocalStoreId);
}

// --- what a full account may still be sent, or write ------------------------ //

type EventLike = { type?: unknown; streamIds?: unknown; content?: unknown; clientData?: unknown; description?: unknown };
type WriterLike = { id?: unknown; clientData?: unknown } | null | undefined;
/** The account's accesses, as the consent plugin reads them. */
type AccessReader = { accesses: { get: (userId: string, query: Record<string, unknown>) => Promise<unknown[]> } };

/** Event types the account ends something with, written on its consent app streams. */
const ENDING_TYPES: ReadonlySet<string> = new Set([ET_REVOKE, ET_REFUSE, ET_INVALIDATE_LINK]);
/** What a counterparty delivers to the inbox. */
const ARRIVAL_TYPES: ReadonlySet<string> = new Set([ET_REQUEST, ET_REVOKE, ET_BACK_CHANNEL]);
/** Their content, clientData and description together, as JSON: the plugin's validators let any key through. */
const ENDING_MAX_BYTES = 16 * 1024;
/** The bound of an offer's capability answer, the largest thing a peer sends. */
const ARRIVAL_MAX_BYTES = 256 * 1024;
/** Attempts to end one relationship or one link that may be stored on a full account. */
const ENDINGS_PER_TARGET = 20;
/** Refused offers a full account may hold in all (they name nothing of the account). */
const MAX_REFUSALS = 1000;
/** Deliveries of one type one relationship (or one link) may hold on a full account. */
const ARRIVALS_PER_WRITER = 100;

function cmcOf (writer: WriterLike): { role?: unknown; kind?: unknown } {
  return ((writer?.clientData as { cmc?: unknown } | null | undefined)?.cmc ?? {}) as { role?: unknown; kind?: unknown };
}

/** What kind of exempt event this is by its type and streams (canonical ids), whatever its size; null for any other. */
function fullAccountClass (event: EventLike): 'ending' | 'arrival' | null {
  const streamIds = event.streamIds;
  if (!Array.isArray(streamIds) || streamIds.length === 0 || typeof event.type !== 'string') return null;
  const type = event.type;
  if (streamIds.every((id) => id === NS_INBOX)) return ARRIVAL_TYPES.has(type) ? 'arrival' : null;
  if (type === ET_REFUSE && streamIds.every((id) => capabilityIdFromResponsesStreamId(id) != null)) return 'arrival';
  return ENDING_TYPES.has(type) && streamIds.every((id) => typeof id === 'string' && (id === NS_APPS || id.startsWith(NS_APPS + ':'))) ? 'ending' : null;
}

function exceeds (event: EventLike, maxBytes: number): boolean {
  return jsonBytesOver([event.content, event.clientData, event.description], maxBytes);
}

/**
 * Event creations a full account may still do, or be sent (they count). What
 * ends a relationship is never refused for the quota, and nothing here is
 * unbounded:
 *
 * - the account's own withdrawal (`consent/revoke-cmc`) of a relationship it
 *   holds, or closing (`consent/invalidate-link-cmc`) of a link still open:
 *   `ENDINGS_PER_TARGET` per relationship or link, and it ends with it;
 * - its refusal of an offer (`consent/refuse-cmc`), which names nothing of the
 *   account: `MAX_REFUSALS` in all;
 * - what a counterparty delivers to the inbox, and a refusal delivered through
 *   a link (a peer cannot know the quota, and a withdrawal refused here would
 *   leave the relationship open on one side): `ARRIVALS_PER_WRITER` of each
 *   type per relationship or link.
 *
 * All of them small. The counts are of what is stored: deleting some makes
 * room. They cannot be taken from the total (an allowance above the quota):
 * an account far above a quota that was lowered must still be able to withdraw.
 * See `leavesFullAccountClass` for the updates of such an event.
 */
async function passesFullAccount (userId: string, writer: WriterLike, event: EventLike, reader: AccessReader): Promise<boolean> {
  const kind = fullAccountClass(event);
  if (kind == null || exceeds(event, kind === 'arrival' ? ARRIVAL_MAX_BYTES : ENDING_MAX_BYTES)) return false;
  const mall = await getMall();
  const type = event.type as string;
  if (kind === 'arrival') {
    const cmc = cmcOf(writer);
    if (typeof writer?.id !== 'string' || !(RELATIONSHIP_ROLES.includes(cmc.role as string) || cmc.kind === 'capability')) return false;
    return (await mall.countLocalEvents(userId, { type, createdBy: writer.id }, ARRIVALS_PER_WRITER)) < ARRIVALS_PER_WRITER;
  }
  if (type === ET_REFUSE) {
    return (await mall.countLocalEvents(userId, { type, streamPrefix: NS_APPS }, MAX_REFUSALS)) < MAX_REFUSALS;
  }
  const key = type === ET_REVOKE ? 'accessId' : 'capabilityId';
  const target = (event.content as Record<string, unknown> | null | undefined)?.[key];
  if (typeof target !== 'string' || target.length === 0) return false;
  const lives = type === ET_REVOKE ? await isRelationship(userId, target) : await isOpenLink(userId, target, reader);
  return lives && (await mall.countLocalEvents(userId, { type, content: { key, value: target } }, ENDINGS_PER_TARGET)) < ENDINGS_PER_TARGET;
}

async function isRelationship (userId: string, accessId: string): Promise<boolean> {
  const storageLayer = await getStorageLayer();
  const access = await new Promise((resolve, reject) => {
    (storageLayer.accesses as unknown as { findOne: (user: { id: string }, query: object, options: null, cb: (err: Error | null, found?: unknown) => void) => void })
      .findOne({ id: userId }, { id: accessId }, null, (err, found) => { if (err != null) reject(err); else resolve(found); });
  });
  return RELATIONSHIP_ROLES.includes(cmcOf(access as WriterLike).role as string);
}

async function isOpenLink (userId: string, capabilityId: string, reader: AccessReader): Promise<boolean> {
  const access = await cmcCapability.findCapabilityAccess({ userId, capabilityId, deps: { mall: reader } });
  return access?.clientData?.cmc?.capability?.state === 'open';
}

/**
 * Whether an update turns an event a full account was allowed to hold into
 * something else: another type or other streams, a content of an ending event
 * that is not the stored one, or a size above its bound (and above what is
 * stored). Such an update is judged like a creation.
 */
function leavesFullAccountClass (stored: EventLike, merged: EventLike): boolean {
  const kind = fullAccountClass(stored);
  if (kind == null) return false;
  if (merged.type !== stored.type || fullAccountClass(merged) !== kind) return true;
  if (kind === 'ending' && !isDeepStrictEqual(merged.content, stored.content)) return true;
  return exceeds(merged, Math.max(kind === 'arrival' ? ARRIVAL_MAX_BYTES : ENDING_MAX_BYTES, jsonBytes([stored.content, stored.clientData, stored.description])));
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

/**
 * Why the quotas set cannot be applied by this server's local store (one
 * replaced by a custom store may lack the optional methods); null when they
 * can. Checked at boot: a quota that cannot be counted would refuse every
 * creation.
 */
function unenforceableQuotas (limits: AccountLimits, missingMethods: readonly string[]): string | null {
  if (missingMethods.length === 0) return null;
  const set = (['maxEvents', 'maxAttachmentBytes'] as const).filter((name) => limits[name] > 0);
  if (set.length === 0) return null;
  return `${set.map((name) => ACCOUNT_LIMIT_KEYS[name]).join(' and ')} cannot be applied: the local data store has no ${missingMethods.join(', ')}. ` +
    'Update the store, or set the quota to 0.';
}

/** The limits in force, as one line for the log. */
function describeAccountLimits (limits: AccountLimits): string {
  return Object.entries(limits).map(([name, value]) => `${name} ${value === 0 ? 'off' : value}`).join(', ');
}

export { UsageCache, QUOTA_KINDS, QUOTA_LIMIT, usage, readAccountLimits, quotaRefusal, quotaAdded, isHeldLocally, NOT_HELD, fullAccountClass, passesFullAccount, leavesFullAccountClass, ENDINGS_PER_TARGET, MAX_REFUSALS, ARRIVALS_PER_WRITER, accountQuotasView, unenforceableQuotas, describeAccountLimits };
export type { QuotaKind, Demand };
