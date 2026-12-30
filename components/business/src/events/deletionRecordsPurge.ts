/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Purge of event deletion records older than a retention (opt-in).
 *
 * A deleted event stays in the local store as a deletion record (its id and
 * `deleted` time, plus what `versioning.deletionMode` keeps), read by
 * `events.get` with `modifiedSince` and `includeDeletions` so that a client
 * syncing its copy learns of the deletion. With
 * `versioning.deletionRecords.retentionDays` above 0, the background pass
 * removes every record deleted more than that many days ago, with the version
 * rows of the event and the files a record still has attached
 * (`keep-everything` keeps them). Off by default (0): records are kept until
 * the account is deleted.
 *
 * Past the retention a client syncing with a `modifiedSince` older than it no
 * longer learns of those deletions: it must read its data again in full.
 *
 * The accounts holding a record past the retention are found first, a batch
 * of accounts at a time (`listUsersWithDeletionsBefore`), and only those are
 * visited; their records go a batch at a time, at most `maxRecords` per pass
 * (the rest at the next one).
 */

export const RETENTION_KEY = 'versioning:deletionRecords:retentionDays';
export const RETENTION_SETTING = 'versioning.deletionRecords.retentionDays';
/** The largest retention a value may hold (the platform store's bound too). */
export const MAX_RETENTION_DAYS = 36500;

const DAY_SECONDS = 24 * 3600;
/** Accounts asked about at once. */
const ACCOUNTS_PER_READ = 1000;
/** Records removed per call of the store. */
export const RECORDS_PER_BATCH = 500;
/** Records removed per pass at most; the rest wait for the next pass. */
export const MAX_RECORDS_PER_PASS = 100000;

/** The local store's removal, as the pass uses it (the mall). */
export type DeletionRecordsStore = {
  /** Null: the store cannot tell, every account is visited. */
  usersWithLocalDeletionsBefore: (userIds: string[], before: number) => Promise<string[] | null>;
  /** Null: the store cannot remove them. */
  removeLocalDeletionsBefore: (userId: string, before: number, limit: number) => Promise<{ records: number; versions: number } | null>;
};

export type PurgeDeps = {
  store: DeletionRecordsStore;
  /** The accounts to look at (the core's, without those under erasure). */
  listUserIds: () => Promise<string[]>;
  retentionDays: number;
  /** pryv seconds, the unit of `deleted` */
  now?: () => number;
  maxRecords?: number;
  logger?: { warn: (msg: string) => void };
};

export type PurgeResult = {
  accounts: number; // accounts listed
  users: number; // accounts that had a record removed
  records: number; // deletion records removed
  versions: number; // their version rows removed
  failed: number; // accounts left for the next pass (a read or a removal failed)
  capped: boolean; // the pass stopped at `maxRecords` with records past the retention left (or the store could not tell)
  unsupported: boolean; // the local store cannot remove deletion records
};

/**
 * One pass: every deletion record deleted before now minus the retention is
 * removed, a batch at a time, within `maxRecords`. An account that fails is
 * logged and left for the next pass; one gone since the listing holds
 * nothing to remove.
 */
export async function purgeEventDeletionRecords (deps: PurgeDeps): Promise<PurgeResult> {
  if (!(deps.retentionDays > 0)) throw new Error('purgeEventDeletionRecords: retentionDays must be above 0');
  const now = deps.now ?? (() => Date.now() / 1000);
  const before = now() - deps.retentionDays * DAY_SECONDS;
  const maxRecords = deps.maxRecords ?? MAX_RECORDS_PER_PASS;
  const userIds = await deps.listUserIds();
  const result: PurgeResult = { accounts: userIds.length, users: 0, records: 0, versions: 0, failed: 0, capped: false, unsupported: false };

  for (let i = 0; i < userIds.length && !result.capped; i += ACCOUNTS_PER_READ) {
    const slice = userIds.slice(i, i + ACCOUNTS_PER_READ);
    let due: string[];
    try {
      due = (await deps.store.usersWithLocalDeletionsBefore(slice, before)) ?? slice;
    } catch (err) {
      // Every account of the batch is visited instead: none is left out on a guess.
      deps.logger?.warn(`[event-deletions-purge] the accounts holding deletion records past the retention could not be found at once, each account of the batch is visited: ${(err as Error).message}`);
      due = slice;
    }
    for (let j = 0; j < due.length; j++) {
      const userId = due[j];
      // another account still holds records: the rest at the next pass
      if (result.records >= maxRecords) { result.capped = true; break; }
      let removedHere = 0;
      try {
        for (;;) {
          const asked = Math.min(RECORDS_PER_BATCH, maxRecords - result.records);
          const r = await deps.store.removeLocalDeletionsBefore(userId, before, asked);
          if (r == null) { result.unsupported = true; return result; }
          result.records += r.records;
          result.versions += r.versions;
          removedHere += r.records;
          if (r.records < asked) break; // this account has no more
          // A full batch at the limit: capped only if this account or one
          // still to visit holds a record past the retention (no empty pass after).
          if (result.records >= maxRecords) {
            result.capped = await anyLeft(deps, [userId, ...due.slice(j + 1), ...userIds.slice(i + ACCOUNTS_PER_READ)], before);
            break;
          }
        }
      } catch (err) {
        result.failed++;
        deps.logger?.warn(`[event-deletions-purge] deletion records of an account not removed, left for the next pass: ${(err as Error).message}`);
      }
      if (removedHere > 0) result.users++;
      // At the limit: the rest at the next pass (capped), or nothing left.
      if (result.capped || result.records >= maxRecords) return result;
    }
  }
  return result;
}

/**
 * Whether one of `userIds` still holds a record deleted before `before`,
 * asked a batch of accounts at a time. True when the store cannot tell or
 * the lookup fails: a pass that might have left some is followed by another.
 */
async function anyLeft (deps: PurgeDeps, userIds: string[], before: number): Promise<boolean> {
  for (let i = 0; i < userIds.length; i += ACCOUNTS_PER_READ) {
    try {
      const found = await deps.store.usersWithLocalDeletionsBefore(userIds.slice(i, i + ACCOUNTS_PER_READ), before);
      if (found == null || found.length > 0) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Read `versioning:deletionRecords:retentionDays`: 0 (or absent) = never
 * purge. Returns null when off; throws on a value that is not a number of
 * days from 0 to MAX_RETENTION_DAYS.
 */
export function readEventDeletionRetentionDays (config: { get: (key: string) => unknown }): number | null {
  const raw = config.get(RETENTION_KEY);
  if (raw == null || raw === 0) return null;
  const problem = retentionValueProblem(raw);
  if (problem != null) throw new Error(problem);
  return raw as number;
}

/** The problems of the setting, as the boot reports them (empty: none). */
export function eventDeletionRetentionProblems (config: { get: (key: string) => unknown }): Array<{ message: string; path: string[] }> {
  const raw = config.get(RETENTION_KEY);
  if (raw == null) return [];
  const problem = retentionValueProblem(raw);
  return problem == null ? [] : [{ message: problem, path: RETENTION_SETTING.split('.') }];
}

function retentionValueProblem (raw: unknown): string | null {
  // Whole days only, as the platform store takes them: a fraction would purge within hours.
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= MAX_RETENTION_DAYS) return null;
  return `${RETENTION_SETTING} must be a whole number of days from 0 (never purge) to ${MAX_RETENTION_DAYS}, got ${JSON.stringify(raw)}`;
}
