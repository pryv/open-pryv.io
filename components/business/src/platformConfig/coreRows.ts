/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import { getLogger } from '@pryv/boiler';
import {
  CORE_RESTART_REV_PREFIX, CORE_HISTORY_PREFIX, CORE_ROW_PREFIX, HISTORY_MAX, UnknownKeyError,
  coreKeyDef, coreRowKeys, coreRowPrefix, isValidCoreId, isValidKeyName, parseRow, serialize, updateRow, casUpdate,
  bumpRevAfterWrite, checkUpdatedBy, historyValue, restartKind, parseRestartRevs, parseHistoryRow, currentRev, listCoreEntries,
  listExactPrefix, seedCandidate, storedValue, sameStored, secretOf, SECRET_SEED_SKIP, prepareWrite
} from './index.ts';
import type { KvStore, Entry, UpdatedBy, WriteOptions, HistoryEntry, HistoryChange, HistoryValue, ScopedConfig } from './index.ts';

/**
 * Writes of the rows of one core (`core-config/<coreId>/<key>`): the
 * per-core keys (`CORE_SCHEMA`) and the platform keys marked `perCore`.
 * Same row shape, same revision (`platform-config-rev`, bumped by every
 * change), same compare-and-set and `ifRev` as the platform rows (index.ts);
 * the restart revision of the core (`core-config-restart-rev/<coreId>`) and
 * its history (`core-config-history/<coreId>/<rev>`, the last HISTORY_MAX
 * changes of that core) are rows of their own, which a core of an earlier
 * release never reads. The API writes the rows of the core that answers only
 * (methods/systemCoreConfig.ts); the loading side is in index.ts.
 */

const logger = getLogger('platform-config');
const REV_DIGITS = 12;

/** A core history entry: a history entry of the platform's shape with the core it concerns. */
export type CoreHistoryEntry = HistoryEntry & { coreId: string };

function rowKey (coreId: string, key: string): string {
  return coreRowPrefix(coreId) + key;
}

function historyPrefix (coreId: string): string {
  if (!isValidCoreId(coreId)) throw new Error(`"${String(coreId)}" is not a core id`);
  return CORE_HISTORY_PREFIX + coreId + '/';
}

function historyKey (coreId: string, rev: number): string {
  return historyPrefix(coreId) + String(rev).padStart(REV_DIGITS, '0');
}

function checkKey (key: string): void {
  if (!isValidKeyName(key) || coreKeyDef(key) == null) throw new UnknownKeyError(key);
}

/** `core-config-restart-rev/<coreId>`: zeros when never written or malformed. */
export async function coreRestartRevs (db: Pick<KvStore, 'getPlatformKv'>, coreId: string): Promise<{ rev: number; hostRev: number }> {
  if (!isValidCoreId(coreId)) return { rev: 0, hostRev: 0 };
  return parseRestartRevs(await db.getPlatformKv(CORE_RESTART_REV_PREFIX + coreId));
}

/**
 * Once rows of the core changed and the revision was bumped: the restart
 * revision of that core for a key read at boot, then the history of that
 * core (the oldest beyond HISTORY_MAX removed). Never throws: logged.
 * Exported for the writers of this module only (sealedUpdate.ts).
 * `restart: false`: the value is the same (a re-key), no restart is asked.
 */
export async function afterCoreChange (db: KvStore, coreId: string, bumped: { rev: number; revBumped: boolean }, by: UpdatedBy,
  changes: Array<{ key: string; before: Entry | null; after: Entry | null }>, opts: WriteOptions, restart = true): Promise<void> {
  if (changes.length === 0) return;
  const rev = bumped.revBumped ? bumped.rev : bumped.rev + 1;
  try {
    const kinds = new Set(restart ? changes.map((c) => restartKind(c.key, 'core')).filter((k) => k != null) : []);
    if (kinds.size > 0) {
      await casUpdate(db, CORE_RESTART_REV_PREFIX + coreId, (raw) => {
        const current = parseRestartRevs(raw);
        return JSON.stringify({
          rev: kinds.has('rev') ? Math.max(current.rev, rev) : current.rev,
          hostRev: kinds.has('hostRev') ? Math.max(current.hostRev, rev) : current.hostRev
        });
      });
    }
  } catch (err) {
    logger.error(`[platform-config-restart] revision ${rev} changed a key read at boot on core ${coreId}, but its restart revision was not recorded (${(err as Error).message}): restart that core`);
  }
  if (!bumped.revBumped) return;
  try {
    const entry: CoreHistoryEntry = {
      rev,
      at: Date.now(),
      updatedBy: by,
      coreId,
      changes: changes.map((c) => ({
        key: c.key,
        before: historyValue(c.key, c.before, opts, coreKeyDef(c.key)),
        after: historyValue(c.key, c.after, opts, coreKeyDef(c.key))
      }))
    };
    await db.setPlatformKv(historyKey(coreId, rev), JSON.stringify(entry));
    const rows = (await listExactPrefix(db, historyPrefix(coreId))).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const old of rows.slice(0, Math.max(0, rows.length - HISTORY_MAX))) await db.replacePlatformKvIfValue(old.key, old.value, null);
  } catch (err) {
    logger.warn(`[platform-config-history] revision ${rev} of core ${coreId} not recorded in its history: ${(err as Error).message}`);
  }
}

/**
 * Writes the value of a key of a row of `coreId` (validated, compare-and-set)
 * and bumps the shared revision. Throws UnknownKeyError (not a key a row of a
 * core may hold), InvalidValueError, RevisionMovedError (`ifRev`), or a store
 * error when the row itself was not written.
 */
export async function setCoreEntry (db: KvStore, coreId: string, key: string, value: unknown, by: UpdatedBy, opts: WriteOptions = {}): Promise<{ before: Entry | null; after: Entry; rev: number; revBumped: boolean }> {
  checkKey(key);
  // A secret key: sealed under this core's key (`opts.seal`, see index.ts `writeSealer`).
  const { stored, updatedAt } = prepareWrite('core', key, value, opts);
  const after: Entry = { key, value: stored, updatedAt, updatedBy: checkUpdatedBy(by) };
  const raw = serialize(after);
  const done = await updateRow(db, rowKey(coreId, key), (current) => {
    const row = parseRow(key, current);
    return row != null && sameStored(row.value, stored, row.updatedAt) ? current : raw;
  }, opts.ifRev);
  const before = parseRow(key, done.before);
  if (done.after === done.before && before != null) return { before, after: before, rev: await currentRev(db), revBumped: false };
  const bumped = await bumpRevAfterWrite(db, `row "${rowKey(coreId, key)}"`);
  await afterCoreChange(db, coreId, bumped, after.updatedBy, [{ key, before, after }], opts);
  return { before, after, ...bumped };
}

/**
 * Deletes the row of a key of `coreId` (the core reads the platform row, else
 * its files, again). A key a row of a core may not hold can be deleted while
 * such a row is in the store; otherwise UnknownKeyError.
 */
export async function unsetCoreEntry (db: KvStore, coreId: string, key: string, by: UpdatedBy, opts: WriteOptions = {}): Promise<{ before: Entry | null; rev: number; revBumped: boolean }> {
  const checkedBy = checkUpdatedBy(by);
  if (!isValidKeyName(key)) throw new UnknownKeyError(key);
  const k = rowKey(coreId, key);
  if (coreKeyDef(key) == null && await db.getPlatformKv(k) == null) throw new UnknownKeyError(key);
  const done = await updateRow(db, k, () => null, opts.ifRev);
  if (done.before == null) return { before: null, rev: await currentRev(db), revBumped: false };
  const before = parseRow(key, done.before);
  const bumped = await bumpRevAfterWrite(db, `deletion of row "${k}"`);
  await afterCoreChange(db, coreId, bumped, checkedBy, [{ key, before, after: null }], opts);
  return { before, ...bumped };
}

/**
 * Copies this core's local values of `keys` (default: every key a row of a
 * core may hold) into rows of `coreId` where none exists, as `seed` does for
 * the platform rows (index.ts): no local value, the release's default or a
 * value the schema refuses is skipped.
 */
export async function seedCore (config: Pick<ScopedConfig, 'getLocal' | 'getScopeAndValue'>, db: KvStore, coreId: string, by: UpdatedBy,
  keys?: string[], opts: WriteOptions = {}): Promise<{ written: string[]; entries: Entry[]; skipped: Array<{ key: string; reason: string }>; rev: number }> {
  const checkedBy = checkUpdatedBy(by);
  const names = keys ?? coreRowKeys();
  for (const key of names) checkKey(key);
  const written: string[] = [];
  const entries: Entry[] = [];
  const skipped: Array<{ key: string; reason: string }> = [];
  let failure: string | null = null;
  for (const key of names) {
    if (failure != null) { skipped.push({ key, reason: failure }); continue; }
    const candidate = seedCandidate(config, key, 'core');
    if ('skip' in candidate) { skipped.push({ key, reason: candidate.skip }); continue; }
    if (secretOf(coreKeyDef(key)) != null && opts.seal == null) { skipped.push({ key, reason: SECRET_SEED_SKIP }); continue; }
    const updatedAt = Date.now();
    const entry: Entry = { key, value: storedValue('core', key, candidate.value, updatedAt, opts), updatedAt, updatedBy: checkedBy };
    try {
      if (await db.setPlatformKvIfAbsent(rowKey(coreId, key), serialize(entry))) {
        written.push(key);
        entries.push(entry);
      } else {
        skipped.push({ key, reason: 'already in the store' });
      }
    } catch (err) {
      if (written.length === 0) throw err;
      failure = 'not written: the store failed (' + (err as Error).message + ')';
      skipped.push({ key, reason: failure });
    }
  }
  if (written.length === 0) return { written, entries, skipped, rev: await currentRev(db) };
  const bumped = await bumpRevAfterWrite(db, `seed of core ${coreId}: ` + written.join(', '));
  await afterCoreChange(db, coreId, bumped, checkedBy, entries.map((after) => ({ key: after.key, before: null, after })), opts);
  return { written, entries, skipped, rev: bumped.rev };
}

/** The recorded changes of the rows of `coreId`, newest first (malformed rows, and rows of another core, left out). */
export async function listCoreHistory (db: Pick<KvStore, 'listPlatformKvEntries'>, coreId: string): Promise<CoreHistoryEntry[]> {
  const out: CoreHistoryEntry[] = [];
  for (const { value } of await listExactPrefix(db, historyPrefix(coreId))) {
    const entry = parseHistoryRow(value);
    if (entry != null) out.push({ ...entry, coreId });
  }
  return out.sort((a, b) => b.rev - a.rev);
}

/**
 * Why a change of the history of a core cannot be reverted, or null (as
 * `revertProblem` of index.ts, for the keys a row of a core may hold).
 */
export function coreRevertProblem (change: HistoryChange, current: Pick<Entry, 'value'> | null): string | null {
  if (coreKeyDef(change.key) == null) return 'not a per-core key of this release';
  if ((change.before != null && !('value' in change.before)) || (change.after != null && !('value' in change.after))) {
    return 'a sensitive value: its history keeps a fingerprint only';
  }
  const now: HistoryValue = current == null ? null : { value: current.value };
  if (!isDeepStrictEqual(now, change.after)) return 'changed since: revert the later changes first, or write the value';
  return null;
}

/** The ids of the cores that have rows, a restart revision or a history in the store. */
export async function coresWithRows (db: Pick<KvStore, 'listPlatformKvEntries'>): Promise<string[]> {
  const ids = new Set<string>();
  for (const prefix of [CORE_ROW_PREFIX, CORE_RESTART_REV_PREFIX, CORE_HISTORY_PREFIX]) {
    for (const { key } of await listExactPrefix(db, prefix)) {
      const id = key.slice(prefix.length).split('/')[0];
      if (isValidCoreId(id)) ids.add(id);
    }
  }
  return [...ids].sort();
}

/**
 * Removes every row, the restart revision and the history of the core
 * `coreId` (a core that left the platform). Answers the number of rows
 * removed. The caller checks that the core is gone (no core-info row).
 */
export async function pruneCore (db: KvStore, coreId: string): Promise<number> {
  let removed = 0;
  const rows = [
    ...await listExactPrefix(db, coreRowPrefix(coreId)),
    ...await listExactPrefix(db, historyPrefix(coreId))
  ];
  const restart = await db.getPlatformKv(CORE_RESTART_REV_PREFIX + coreId);
  if (restart != null) rows.push({ key: CORE_RESTART_REV_PREFIX + coreId, value: restart });
  for (const row of rows) {
    if (await db.replacePlatformKvIfValue(row.key, row.value, null)) removed++;
  }
  return removed;
}

/** Every well-formed row of `coreId` (re-exported for the methods). */
export { listCoreEntries };
