/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import {
  ROW_PREFIX, coreRowPrefix, defOf, parseRow, serialize, valueErrors, crossCheckProblems, currentRev, bumpRevAfterWrite, afterChange,
  checkUpdatedBy, isValidKeyName, isValidCoreId, UnknownKeyError, InvalidValueError, RevisionMovedError, ConcurrentChangeError
} from './index.ts';
import type { KvStore, Entry, Family, UpdatedBy, WriteOptions } from './index.ts';
import { afterCoreChange } from './coreRows.ts';
import { secretOf } from './schema.ts';
import { seal, sealingKey, openingKeys, openWithAny, destinationOf, SecretKeyError } from './secrets.ts';
import type { SecretKeyMaterial, SecretRefusal } from './secrets.ts';

/**
 * A change of the value of a secret row made on what the row holds now
 * (`updateSealedEntry`): the row read, opened with this core's key, changed by
 * the caller, checked, sealed again and written by compare-and-set on the very
 * row read. The third and last place, with `seal` and `open` (secrets.ts),
 * where a clear secret and a row meet: the clear value lives in this function
 * and in the caller's `mutate` only; callers answer public views.
 *
 * Used by the acts that change part of a secret (one SSO provider of a core,
 * a signing key of the platform) and by the re-key tools (a row opened with a
 * former key, sealed with the current one). Never by the generic PUT.
 */

/** A row that does not open on this core: changed partly, it would lose what this core cannot read. */
export class SealedRowUnreadableError extends Error {
  refused: SecretRefusal;
  key: string;
  constructor (key: string, refused: SecretRefusal) {
    super(`the stored value of "${key}" does not open on this core (${refused}): it is not changed partly; set it whole again, or check this core's key`);
    this.name = 'SealedRowUnreadableError';
    this.key = key;
    this.refused = refused;
  }
}

/** The result of a change refused by the key's cross-check on this core's configuration (messages without values). */
export class SealedCrossCheckError extends Error {
  key: string;
  problems: string[];
  constructor (key: string, problems: string[]) {
    super(`the value of "${key}" would make this core's configuration invalid: ${problems.join('; ')}`);
    this.name = 'SealedCrossCheckError';
    this.key = key;
    this.problems = problems;
  }
}

/** The compare-and-set tries when the row moved between its read and the write. */
export const SEALED_UPDATE_ATTEMPTS = 3;

export type SealedUpdateOptions = Pick<WriteOptions, 'ifRev' | 'fingerprint'> & {
  /** The reader of the destination of a key bound to one (`boundTo`), default this core's configuration. */
  read?: (path: string) => unknown;
  /** The keys tried to open the row, in order (default: this core's, `openingKeys`). */
  openWith?: ReadonlyArray<SecretKeyMaterial | null>;
  /** The key that seals the result (default: this core's sealing key; SecretKeyError when there is none). */
  sealWith?: SecretKeyMaterial;
  /**
   * Seal the result with the destination values sealed beside the former one
   * (a re-key: same value, same destination) instead of reading it again.
   */
  keepDestination?: boolean;
  /** false: no schema nor cross-check of the result (a re-key: the value is the one stored). Default true. */
  checks?: boolean;
  /**
   * true: the value is the one stored, only the key that seals it changes (a
   * re-key): recorded in the history, but no restart is asked for a key read
   * at boot (the cores already run this value).
   */
  sameValue?: boolean;
};

export type SealedUpdateResult = {
  before: Entry | null;
  after: Entry | null;
  rev: number;
  revBumped: boolean;
  /** The value now stored, opened (undefined: the row removed, or nothing written). For the caller's public view only. */
  opened: unknown;
  /** The value the row held, opened (undefined: no row). For the caller's public view only. */
  previous: unknown;
};

type Reader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

function rowKeyOf (family: Family, coreId: string, key: string): string {
  return family === 'platform' ? ROW_PREFIX + key : coreRowPrefix(coreId) + key;
}

/**
 * Changes the value of the secret row `key` of `family` (of `coreId` for a row
 * of a core) to `mutate(current)`: `current` is the opened value (undefined:
 * no row), a copy the callback may change; answering undefined removes the
 * row. A row that does not open with `opts.openWith` throws
 * SealedRowUnreadableError (nothing written). The result is checked (schema
 * and value check, then the key's cross-check: InvalidValueError,
 * SealedCrossCheckError) unless `opts.checks === false`, sealed with a new
 * time (SecretKeyError when this core cannot seal), and written by
 * compare-and-set on the row read: a row that moved meanwhile is read and
 * changed again, at most SEALED_UPDATE_ATTEMPTS times
 * (ConcurrentChangeError), or with `opts.ifRev` not at all
 * (RevisionMovedError). Then the revision is bumped and the change recorded
 * (history by fingerprint, restart revision of a key read at boot, unless
 * `opts.sameValue`). Pins,
 * `platform.configStore.secrets: false` and the lockdown are the callers'.
 */
export async function updateSealedEntry (db: KvStore, family: Family, coreId: string, key: string, config: Reader,
  mutate: (current: unknown) => unknown, by: UpdatedBy, opts: SealedUpdateOptions = {}): Promise<SealedUpdateResult> {
  const checkedBy = checkUpdatedBy(by);
  if (!isValidKeyName(key)) throw new UnknownKeyError(key);
  if (family === 'core' && !isValidCoreId(coreId)) throw new Error(`"${String(coreId)}" is not a core id`);
  const def = defOf(family, key);
  const checks = opts.checks !== false;
  if (checks && (def == null || secretOf(def) == null)) throw new UnknownKeyError(key);
  const rowKey = rowKeyOf(family, coreId, key);
  const openWith = opts.openWith ?? openingKeys(family, config);
  for (let attempt = 0; attempt < SEALED_UPDATE_ATTEMPTS; attempt++) {
    const raw = await db.getPlatformKv(rowKey);
    if (opts.ifRev != null) {
      const rev = await currentRev(db);
      if (rev !== opts.ifRev) throw new RevisionMovedError(rev);
    }
    const before = parseRow(key, raw);
    if (raw != null && before == null) throw new SealedRowUnreadableError(key, 'secret-damaged');
    let previous: unknown;
    let previousDest: unknown;
    if (before != null) {
      const o = openWithAny(family, coreId, key, before.value, before.updatedAt, openWith);
      if ('refused' in o) throw new SealedRowUnreadableError(key, o.refused);
      if (checks && valueErrors(key, o.value, family) != null) throw new SealedRowUnreadableError(key, 'secret-damaged');
      previous = o.value;
      previousDest = o.hasDest ? o.dest : undefined;
    }
    const next = mutate(previous === undefined ? undefined : structuredClone(previous));
    let out: string | null;
    let after: Entry | null = null;
    if (next === undefined) {
      out = null;
    } else {
      if (checks) {
        const errors = valueErrors(key, next, family);
        if (errors != null) throw new InvalidValueError(key, errors);
        const problems = await crossCheckProblems(config, key, next, family);
        if (problems.length > 0) throw new SealedCrossCheckError(key, problems);
      }
      let material = opts.sealWith;
      if (material == null) {
        const k = sealingKey(family, config);
        if ('problem' in k) throw new SecretKeyError(k.problem);
        material = k.material;
      }
      const bound = secretOf(def)?.boundTo ?? [];
      const read = opts.read ?? ((p: string) => config.get(p));
      const dest = opts.keepDestination === true ? previousDest : (bound.length > 0 ? destinationOf(bound, read) : undefined);
      const at = Date.now();
      after = { key, value: seal(family, coreId, key, next, at, material, dest), updatedAt: at, updatedBy: checkedBy };
      out = serialize(after);
    }
    if (out == null && raw == null) {
      return { before: null, after: null, rev: await currentRev(db), revBumped: false, opened: undefined, previous: undefined };
    }
    const written = raw == null
      ? await db.setPlatformKvIfAbsent(rowKey, out as string)
      : await db.replacePlatformKvIfValue(rowKey, raw, out);
    if (!written) {
      if (opts.ifRev != null) throw new RevisionMovedError(await currentRev(db));
      continue;
    }
    const bumped = await bumpRevAfterWrite(db, `row "${rowKey}"`);
    const change = [{ key, before, after }];
    const writeOpts: WriteOptions = opts.fingerprint != null ? { fingerprint: opts.fingerprint } : {};
    const restart = opts.sameValue !== true;
    if (family === 'platform') await afterChange(db, bumped, checkedBy, change, writeOpts, restart);
    else await afterCoreChange(db, coreId, bumped, checkedBy, change, writeOpts, restart);
    return { before, after, ...bumped, opened: next, previous };
  }
  throw new ConcurrentChangeError(rowKey);
}
