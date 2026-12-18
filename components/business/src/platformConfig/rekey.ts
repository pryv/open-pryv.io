/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { listEntries, listCoreEntries, isValidCoreId } from './index.ts';
import type { KvStore, Entry, Family, UpdatedBy } from './index.ts';
import { isSealed, sealingKey, keyMaterial, openWithAny, SecretKeyError } from './secrets.ts';
import type { SecretKeyMaterial } from './secrets.ts';
import { updateSealedEntry, SealedRowUnreadableError } from './sealedUpdate.ts';
import { readKeyRoot } from '../keys/keyRoot.ts';
import { resealOtlpHeadersRow } from '../observability/otlpHeaders.ts';
import type { ObservabilityRows } from '../observability/otlpHeaders.ts';

/**
 * The secret rows sealed again under this core's current key, after a change
 * of that key: the platform rows (`platform-config/*`) from a former key root,
 * the rows of this core (`core-config/<coreId>/*`: its secrets and its
 * override rows) from a former `core.secretsKey`. Each row: opened with the
 * former key, sealed with the current one, same value and same destination
 * values, a new time, by compare-and-set (`updateSealedEntry`): one revision
 * and one history entry per row. The fingerprint of a row changes with the
 * key that seals it (the value is the same). A row that already opens under
 * the current key is skipped; one that opens under neither is listed and
 * left. Never a value in an answer or an error.
 *
 * Building blocks: a declared change of `auth.keyRoot` runs
 * `rekeyPlatformSecretRows` once every core runs the new root.
 */

type Reader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/** The result of a re-key of one family: rows sealed again, rows already under the current key, rows left (their keys). */
export type RekeyResult = {
  resealed: number;
  alreadyCurrent: number;
  unopened: string[];
  /** The rows sealed again (or that would be, `dryRun`), with their fingerprints before and after (after: null in a dry run). */
  changes: Array<{ key: string; before: string; after: string | null }>;
};

function readLocal (config: Reader, path: string): unknown {
  return typeof config.getLocal === 'function' ? config.getLocal(path) : config.get(path);
}

async function rekeyRows (db: KvStore, config: Reader, family: Family, coreId: string, entries: Entry[], old: SecretKeyMaterial,
  current: SecretKeyMaterial, opts: { dryRun?: boolean; by: UpdatedBy }): Promise<RekeyResult> {
  const out: RekeyResult = { resealed: 0, alreadyCurrent: 0, unopened: [], changes: [] };
  for (const entry of entries) {
    if (!isSealed(entry.value)) continue;
    if (entry.value.kc === current.check) { out.alreadyCurrent++; continue; }
    if (entry.value.kc !== old.check || 'refused' in openWithAny(family, coreId, entry.key, entry.value, entry.updatedAt, [old])) {
      out.unopened.push(entry.key);
      continue;
    }
    if (opts.dryRun === true) {
      out.resealed++;
      out.changes.push({ key: entry.key, before: entry.value.fp, after: null });
      continue;
    }
    try {
      const done = await updateSealedEntry(db, family, coreId, entry.key, config, (value) => value, opts.by,
        { openWith: [current, old], sealWith: current, keepDestination: true, checks: false });
      out.resealed++;
      const after = done.after?.value;
      out.changes.push({ key: entry.key, before: entry.value.fp, after: isSealed(after) ? after.fp : null });
    } catch (err) {
      if (!(err instanceof SealedRowUnreadableError)) throw err;
      out.unopened.push(entry.key);
    }
  }
  return out;
}

/**
 * Seals the platform secret rows again under this core's key root
 * (`auth.keyRoot`, which must be set: SecretKeyError otherwise) when they
 * open under the former root `oldRootIkm`, and the stored OTLP headers row
 * (`telemetry`: `resealed`, `current`, `unopened`, `none`). `db`: the
 * platform store (its key-value rows and, for the headers, its
 * observability rows). `dryRun`: nothing written.
 */
export async function rekeyPlatformSecretRows (db: KvStore & ObservabilityRows, config: Reader, oldRootIkm: string,
  opts: { dryRun?: boolean; by: UpdatedBy }): Promise<RekeyResult & { telemetry: 'resealed' | 'current' | 'unopened' | 'none' }> {
  const sealing = sealingKey('platform', config);
  if ('problem' in sealing) throw new SecretKeyError(sealing.problem);
  const old = keyMaterial('platform', oldRootIkm);
  if (old == null) throw new Error('no former key root given');
  const coreId = String(readLocal(config, 'core:id') || 'single');
  const result = await rekeyRows(db, config, 'platform', coreId, await listEntries(db), old, sealing.material, opts);
  const root = readKeyRoot({ get: (p: string) => readLocal(config, p) });
  const telemetry = root == null ? 'none' : await resealOtlpHeadersRow(db, oldRootIkm, root.ikm, { dryRun: opts.dryRun });
  return { ...result, telemetry };
}

/**
 * Seals the rows of this core (`coreId`) again under its `core.secretsKey`
 * (SecretKeyError when it has none) when they open under the former key
 * `oldCoreKey`. The rows of other cores are never read. `dryRun`: nothing
 * written.
 */
export async function rekeyCoreSecretRows (db: KvStore, config: Reader, coreId: string, oldCoreKey: string,
  opts: { dryRun?: boolean; by: UpdatedBy }): Promise<RekeyResult> {
  if (!isValidCoreId(coreId)) throw new Error(`"${String(coreId)}" is not a core id`);
  const sealing = sealingKey('core', config);
  if ('problem' in sealing) throw new SecretKeyError(sealing.problem);
  const old = keyMaterial('core', oldCoreKey);
  if (old == null) throw new Error('the former core.secretsKey given is shorter than a core.secretsKey');
  return await rekeyRows(db, config, 'core', coreId, await listCoreEntries(db, coreId), old, sealing.material, opts);
}
