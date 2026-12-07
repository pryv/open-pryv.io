/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What becomes of an account's managed data (the `_managed` store) when the
 * account is erased, and how long it is kept afterwards.
 *
 * `managedStorage.onUserDelete`:
 *  - `keep` (default): the data stays, under a retention record naming the
 *    account by id and by the keyed hash of its username (the erasure
 *    ledger's key), never by its name. Only the /system routes of the core
 *    that held the account read and purge it: every access of the account
 *    (its platform accesses included) went with the account.
 *  - `erase`: the data is purged with the account.
 * `managedStorage.retentionDays`: retained data older than this many days
 * (since the erasure) is purged by the retention pass; null keeps it until
 * purged through the /system route.
 *
 * The store comes in as a parameter (`ManagedRetentionStore`): the deletion
 * step, the retention pass and the tests hand it.
 */

export type ManagedDataOutcome = 'none' | 'erased' | 'retained';
export type ManagedOnUserDelete = 'keep' | 'erase';

export type ManagedRetentionConfig = {
  onUserDelete: ManagedOnUserDelete;
  /** Whole days, or null: kept until purged. */
  retentionDays: number | null;
};

/** The retention record's fields read here. */
export type RetainedRecordView = { userId: string; deletedAt: number };

/** What `retainUser` is given here. */
export type RetentionRecordFields = {
  deletedAt: number;
  coreId: string | null;
  usernameHash: string | null;
  usernameHashKeyId: string | null;
  /** Orphans only (see `adoptOrphans`). */
  origin?: 'orphan';
  deletedAtSource?: 'ledger' | 'adoption';
};

/** The methods of the managed storage used here (see storages/interfaces/managedStorage). */
export type ManagedRetentionStore = {
  countUserData: (userId: string) => Promise<{ streams: number; events: number }>;
  retainUser: (userId: string, record: RetentionRecordFields) => Promise<void>;
  getRetained: (userId: string) => Promise<RetainedRecordView | null>;
  listRetained: (options?: { limit?: number | null, skip?: number | null }) => Promise<RetainedRecordView[]>;
  purgeUser: (userId: string) => Promise<void>;
};

/** The store as the orphan pass uses it. */
export type ManagedOrphanStore = ManagedRetentionStore & {
  listUserIdsWithData: (options?: { after?: string | null, limit?: number | null }) => Promise<string[]>;
};

type Problem = { message: string; path: string[] };
type ConfigReader = { get (key: string): unknown };

const BASE_PATH = ['managedStorage'];
export const ON_USER_DELETE_MODES: readonly ManagedOnUserDelete[] = Object.freeze(['keep', 'erase']);
const DAY_SECONDS = 24 * 60 * 60;

const isPositiveInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;

/** The settings, defaults filled in; a malformed value reads as its default (checked at boot). */
export function managedRetentionConfig (config: ConfigReader): ManagedRetentionConfig {
  let mode: unknown = null;
  let days: unknown = null;
  try {
    mode = config.get('managedStorage:onUserDelete');
    days = config.get('managedStorage:retentionDays');
  } catch {
    // defaults
  }
  return {
    onUserDelete: mode === 'erase' ? 'erase' : 'keep',
    retentionDays: isPositiveInt(days) ? days : null
  };
}

/** Boot-time check of `managedStorage.onUserDelete` and `managedStorage.retentionDays`. */
export function describeManagedRetentionConfig (config: ConfigReader): { problems: Problem[] } {
  const problems: Problem[] = [];
  let mode: unknown;
  let days: unknown;
  try {
    mode = config.get('managedStorage:onUserDelete');
    days = config.get('managedStorage:retentionDays');
  } catch {
    return { problems };
  }
  if (mode != null && !ON_USER_DELETE_MODES.includes(mode as ManagedOnUserDelete)) {
    problems.push({ message: `must be one of: ${ON_USER_DELETE_MODES.join(', ')}. Got: ${JSON.stringify(mode)}.`, path: [...BASE_PATH, 'onUserDelete'] });
  }
  if (days != null && !isPositiveInt(days)) {
    problems.push({ message: `must be a whole number of days >= 1, or null (kept until purged). Got: ${JSON.stringify(days)}.`, path: [...BASE_PATH, 'retentionDays'] });
  }
  return { problems };
}

/**
 * The erasure of an account's managed data, by the mode in force. Idempotent
 * (a resumed erasure runs it again): in `keep` mode the record is written
 * again with the same `deletedAt` (the erasure's start). In `erase` mode the
 * data and any retention record of the id are purged. In `keep` mode an
 * account without managed data leaves nothing behind (its empty storage
 * removed), unless a retention record of its id is already there (an account
 * restored over data retained under its id): that record and its data stay.
 */
export async function settleManagedData (store: ManagedRetentionStore, account: { id: string }, facts: {
  mode: ManagedOnUserDelete;
  /** Seconds since the epoch. */
  deletedAt: number;
  coreId: string | null;
  usernameHash: string | null;
  usernameHashKeyId: string | null;
}): Promise<ManagedDataOutcome> {
  const counts = await store.countUserData(account.id);
  const hasData = counts.streams + counts.events > 0;
  if (facts.mode === 'erase') {
    const had = hasData || (await store.getRetained(account.id)) != null;
    await store.purgeUser(account.id);
    return had ? 'erased' : 'none';
  }
  if (!hasData) {
    if ((await store.getRetained(account.id)) != null) return 'retained';
    await store.purgeUser(account.id);
    return 'none';
  }
  await store.retainUser(account.id, {
    deletedAt: facts.deletedAt,
    coreId: facts.coreId,
    usernameHash: facts.usernameHash,
    usernameHashKeyId: facts.usernameHashKeyId
  });
  return 'retained';
}

export type ExpiredPurge = { userId: string; deletedAt: number; streams: number; events: number };

/**
 * Purges the retained data whose erasure is older than `retentionDays`
 * (records and data). A record whose id is a live account of this core (an
 * account restored over data retained under its id) is skipped. Returns what
 * went and what was skipped; `onPurged` is called after each purge (the
 * audit record; it catches its own failures, a throw stops the pass).
 */
export async function purgeExpiredRetained (store: ManagedRetentionStore, options: {
  retentionDays: number;
  /** Seconds since the epoch. */
  now: number;
  isLive: (userId: string) => Promise<boolean>;
  onPurged?: (purge: ExpiredPurge) => Promise<void>;
}): Promise<{ purged: ExpiredPurge[]; skippedLive: string[] }> {
  const purged: ExpiredPurge[] = [];
  const skippedLive: string[] = [];
  if (!isPositiveInt(options.retentionDays)) return { purged, skippedLive };
  const cutoff = options.now - options.retentionDays * DAY_SECONDS;
  for (const record of await store.listRetained()) {
    // Oldest deletion first: the first record inside the period ends the pass.
    if (!(record.deletedAt < cutoff)) break;
    if (await options.isLive(record.userId)) {
      skippedLive.push(record.userId);
      continue;
    }
    const counts = await store.countUserData(record.userId);
    await store.purgeUser(record.userId);
    const purge = { userId: record.userId, deletedAt: record.deletedAt, streams: counts.streams, events: counts.events };
    purged.push(purge);
    if (options.onPurged != null) await options.onPurged(purge);
  }
  return { purged, skippedLive };
}

/** What the erasure ledger says of an id (see `adoptOrphans`); `deletedAt` in seconds. */
export type LedgerFacts = { deletedAt: number; usernameHash: string | null; usernameHashKeyId: string | null; coreId: string | null };

export type OrphanAdoption = {
  userId: string;
  deletedAt: number;
  deletedAtSource: 'ledger' | 'adoption';
  streams: number;
  events: number;
};

/** The orphan pass's memory between passes (of one process). */
export type OrphanPassState = { candidates: Set<string> };

export type OrphanPassResult = {
  /** Adopted: a retention record written. */
  adopted: OrphanAdoption[];
  /** Without live rows (deletion records, an empty file): purged, no record. */
  cleaned: string[];
  /** Seen for the first time: adopted at the next pass if still orphans. */
  firstSightings: string[];
  /** Ids skipped by a check that could not answer (asked again next pass). */
  unchecked: string[];
};

/**
 * Adopt the orphan managed data: rows of an id that is not an account of
 * this core, has no retention record and no erasure in progress (an account
 * erased while the store was off, a write landing after the erasure step, a
 * native restore of an older dump...). Such data is never purged for looking
 * orphaned: it gets a retention record and is from then on ordinary retained
 * data (listed, read and purged through the /system routes, expired by
 * `managedStorage.retentionDays`).
 *
 * - The live ids are read once; a failed read throws (nothing done).
 * - An id is adopted on its second sighting: it must have been a candidate in
 *   the previous pass of this process too (`state`, replaced at the end of a
 *   pass), so a restore or an account creation in flight is never adopted. A
 *   restart only delays.
 * - Before adopting, liveness is read again (`isLive`: an unreadable answer
 *   counts as live). An id without live rows is purged, no record.
 * - The record's `deletedAt` (seconds) comes from the erasure ledger when it
 *   has a record of the id (`ledgerFacts`), else it is the adoption time
 *   (`now`): the retention period then starts at the adoption, never earlier.
 * - A check that throws skips the id for this pass. A failed retention or
 *   erasure-record check, or an unreadable liveness, also drops it from the
 *   candidates: it needs two more passes to be adopted. A failed ledger read
 *   keeps it a candidate. Kept so on purpose: the cautious side, an
 *   adoption is only delayed.
 */
export async function adoptOrphans (store: ManagedOrphanStore, deps: {
  state: OrphanPassState;
  listLiveIds: () => Promise<Iterable<string>>;
  isLive: (userId: string) => Promise<boolean>;
  erasureInProgress: (userId: string) => Promise<boolean>;
  ledgerFacts: (userId: string) => Promise<LedgerFacts | null>;
  /** Ids the store may hold that no route could name: never adopted. */
  isIdForm: (userId: string) => boolean;
  coreId: string | null;
  /** Seconds since the epoch. */
  now: number;
  pageSize?: number;
  /** Called after each adoption (the platform trail; it catches its own failures, a throw stops the pass). */
  onAdopted?: (adoption: OrphanAdoption) => Promise<void>;
}): Promise<OrphanPassResult> {
  const live = new Set(await deps.listLiveIds());
  const previous = deps.state.candidates;
  const next = new Set<string>();
  const result: OrphanPassResult = { adopted: [], cleaned: [], firstSightings: [], unchecked: [] };
  const pageSize = deps.pageSize ?? 1000;
  let after: string | null = null;
  for (;;) {
    const page = await store.listUserIdsWithData({ after, limit: pageSize });
    for (const userId of page) {
      if (live.has(userId) || !deps.isIdForm(userId)) continue;
      try {
        if ((await store.getRetained(userId)) != null) continue;
        if (await deps.erasureInProgress(userId)) continue;
      } catch {
        result.unchecked.push(userId);
        continue;
      }
      if (!previous.has(userId)) {
        next.add(userId);
        result.firstSightings.push(userId);
        continue;
      }
      let liveNow: boolean;
      try {
        liveNow = await deps.isLive(userId);
      } catch {
        liveNow = true;
      }
      if (liveNow) continue;
      const counts = await store.countUserData(userId);
      if (counts.streams + counts.events === 0) {
        await store.purgeUser(userId);
        result.cleaned.push(userId);
        continue;
      }
      let facts: LedgerFacts | null;
      try {
        facts = await deps.ledgerFacts(userId);
      } catch {
        // Still an orphan: tried again next pass.
        next.add(userId);
        result.unchecked.push(userId);
        continue;
      }
      const deletedAtSource: OrphanAdoption['deletedAtSource'] = facts != null ? 'ledger' : 'adoption';
      const record: RetentionRecordFields = {
        deletedAt: facts?.deletedAt ?? deps.now,
        coreId: facts != null ? facts.coreId : deps.coreId,
        usernameHash: facts?.usernameHash ?? null,
        usernameHashKeyId: facts?.usernameHashKeyId ?? null,
        origin: 'orphan',
        deletedAtSource
      };
      await store.retainUser(userId, record);
      const adoption: OrphanAdoption = { userId, deletedAt: record.deletedAt, deletedAtSource, streams: counts.streams, events: counts.events };
      result.adopted.push(adoption);
      if (deps.onAdopted != null) await deps.onAdopted(adoption);
    }
    if (page.length < pageSize) break;
    after = page[page.length - 1];
  }
  deps.state.candidates = next;
  return result;
}
