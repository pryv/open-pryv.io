/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isDeepStrictEqual } from 'node:util';
import { STORE_SCOPES } from '@pryv/boiler';
import { keyDef, coreKeyDef, isCoreKey, valueErrors, rowNotApplied, rowLoadable, configStoreSettings, isPinnedLocal, NOT_IN_STORE, BOOT_REQUIRED_KEYS, secretOf } from './index.ts';
import type { Entry, NotApplied, LocalConfig } from './index.ts';
import { isSealed, openingKeys, materialFor, fingerprintWith } from './secrets.ts';
import { EXTRA_TOP_LEVEL_KEYS, findRule, matchScore } from '../effectiveConfig/classification.ts';
import { encodePath } from '../effectiveConfig/snapshot.ts';
import type { ConfigScope } from '../effectiveConfig/snapshot.ts';

/**
 * What each line of this core's own configuration (its files, its
 * environment, its command line) does now that the platform store can hold
 * values: for every key set there, one of
 *
 * - `removable`: the line changes nothing, it can be removed: its value is
 *   the default (what the core reads without it), or the platform store
 *   row this core applies (a row of this core first, for the keys a row of
 *   a core may hold; a per-core key line is `movable` to a row of this core);
 * - `movable`: a key the platform store can hold, set here with its own
 *   value: move it (`bin/platform-config.js seed`, the portal), then remove
 *   the line;
 * - `floor`: it stays in this core's files: not a key the store holds in
 *   this release (with the reason), pinned / ignored by this core's
 *   `platform.configStore`, its row not applied on this core, or a line of
 *   a sign-in policy key (`KeyDef.floor`): this core's minimum,
 *   never `removable` (removing it drops the minimum), even when equal to
 *   the default or to the row.
 *
 * A line a boot check requires (`BOOT_REQUIRED_KEYS`) equal to the row is
 * `removable` too: the core then takes the value from its boot cache, else
 * from the store at boot (platformConfig/deferred.ts); the reason says to keep
 * it where the core may be downgraded, or its cache cleared while the store
 * does not answer.
 *
 * No value is reported (secrets live in these layers). Only the sections the
 * configuration knows are read (the environment holds every variable of the
 * process). A subtree the effective configuration reports as one redacted
 * entry (`secret` or `opaque`) is one key here too, its inner names left
 * out. Keys use the encoded path of the effective configuration's `keys`;
 * an array is one key (the effective configuration lists an array of
 * objects per element, `<key>.<i>.<field>`).
 */

export type FilesReportStatus = 'floor' | 'movable' | 'removable';
export type FilesReportLine = { key: string; layers: string[]; status: FilesReportStatus; reason: string };

/** The layers an operator writes, by their scope name, with the label the report gives them. */
const OPERATOR_SCOPES: Readonly<Record<string, string>> = Object.freeze({
  'override-file': 'override-file',
  'bootstrap-file': 'bootstrap-file',
  'host-config': 'host-config',
  argv: 'argv',
  env: 'env',
  base: 'base-file'
});
/** Scopes that are neither the operator's nor a fallback (above the files, or tests). */
const NOT_FALLBACK = new Set(['memory', ...STORE_SCOPES, 'test']);
const MAX_DEPTH = 12;

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function getOwn (tree: unknown, segments: readonly string[]): { found: boolean; value?: unknown } {
  let cur: unknown = tree;
  for (const seg of segments) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
    cur = cur[seg];
  }
  return { found: cur !== undefined, value: cur };
}

/**
 * The keys set under `node`: one per leaf, and one for a whole subtree the
 * effective configuration reports as a single redacted entry (a rule of class
 * `secret` or `opaque`), whose inner names are not listed either.
 */
function leaves (node: unknown, segments: string[], depth: number, out: string[][]): void {
  const rule = findRule(segments);
  if (rule != null && (rule.class === 'secret' || rule.class === 'opaque')) {
    if (node !== undefined) out.push(segments);
    return;
  }
  // A key whose row replaces the files' value whole (`hostings`, a credential such as `services.email.smtp.auth`): one line, compared whole.
  if (keyDef(segments.join('.'))?.replaces === true || coreKeyDef(segments.join('.'))?.replaces === true) {
    if (node !== undefined) out.push(segments);
    return;
  }
  if (isPlainObject(node) && depth < MAX_DEPTH) {
    for (const k of Object.keys(node)) leaves(node[k], [...segments, k], depth + 1, out);
    return;
  }
  if (node !== undefined) out.push(segments);
}

export type FilesReportInput = {
  /** The configuration layers, highest priority first (effectiveConfig `scopesFromStores`). */
  scopes: ConfigScope[];
  /** The platform store's rows, by key. */
  rows: ReadonlyMap<string, Entry>;
  /** This core's configuration (its `platform.configStore`, the keys' local checks). */
  config: LocalConfig;
  /** The rows this core does not apply (`notAppliedRows`; without it, the keys' cross-checks are not run). */
  notApplied?: ReadonlyMap<string, NotApplied>;
  /** This core's own rows (per-core keys, and the platform keys marked `perCore`), by key. */
  coreRows?: ReadonlyMap<string, Entry>;
  /** This core's own rows it does not apply (`notAppliedCoreRows`; without it, the keys' cross-checks are not run). */
  coreNotApplied?: ReadonlyMap<string, NotApplied>;
};

export function filesReport ({ scopes, rows, config, notApplied: rowsNotApplied, coreRows, coreNotApplied }: FilesReportInput): FilesReportLine[] {
  const defaultTree = scopes.find((s) => s.name === 'default-file')?.tree ?? {};
  const knownTop = new Set<string>([...Object.keys(defaultTree), ...EXTRA_TOP_LEVEL_KEYS]);
  const operator = scopes.filter((s) => Object.prototype.hasOwnProperty.call(OPERATOR_SCOPES, s.name));
  const lastOperator = scopes.reduce((at, s, i) => Object.prototype.hasOwnProperty.call(OPERATOR_SCOPES, s.name) ? i : at, -1);
  const fallback = scopes.slice(lastOperator + 1).filter((s) => !NOT_FALLBACK.has(s.name));
  const settings = configStoreSettings(config);

  const byKey = new Map<string, { segments: string[]; layers: string[]; value: unknown }>();
  for (const scope of operator) {
    const found: string[][] = [];
    for (const top of Object.keys(scope.tree)) if (knownTop.has(top)) leaves(scope.tree[top], [top], 1, found);
    for (const segments of found) {
      const key = encodePath(segments);
      const line = byKey.get(key);
      if (line != null) line.layers.push(OPERATOR_SCOPES[scope.name]);
      // Highest layer first: its value is the one in force among the operator's.
      else byKey.set(key, { segments, layers: [OPERATOR_SCOPES[scope.name]], value: getOwn(scope.tree, segments).value });
    }
  }

  const out: FilesReportLine[] = [];
  for (const [key, { segments, layers, value }] of [...byKey].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const { status, reason } = classify(segments, value);
    out.push({ key, layers, status, reason });
  }
  return out;

  function classify (segments: string[], value: unknown): { status: FilesReportStatus; reason: string } {
    const name = segments.join('.');
    // A sign-in policy key (`KeyDef.floor`): the line is this core's minimum, whatever its value.
    const minimum = keyDef(name)?.floor != null;
    for (const scope of minimum ? [] : fallback) {
      const def = getOwn(scope.tree, segments);
      if (!def.found) continue;
      if (isDeepStrictEqual(def.value, value)) return { status: 'removable', reason: 'equal to the default: the core reads the same value without this line' };
      break;
    }
    if (keyDef(name) == null && coreKeyDef(name) == null) return { status: 'floor', reason: floorReason(segments) };
    if (settings.ignore) return { status: 'floor', reason: 'this core loads no value from the platform store (platform.configStore.ignore)' };
    if (isPinnedLocal(settings, name)) return { status: 'floor', reason: 'this core takes the key from its own files (platform.configStore.localOnly)' };
    // A row of this core first (a per-core key, or a platform key marked `perCore`), then the platform row.
    const coreRow = coreKeyDef(name) != null ? coreRows?.get(name) : undefined;
    if (coreRow != null && rowLoadable(name, coreRow.value, 'core')) {
      const notApplied = coreNotApplied != null ? coreNotApplied.get(name) ?? null : rowNotApplied(config, coreRow, settings, 'core');
      if (notApplied == null) {
        if (isSealed(coreRow.value)) {
          return equalSecret(config, 'core', name, coreRow.value, value)
            ? { status: 'removable', reason: 'equal to the sealed row of this core in the platform store (compared by fingerprint), which this core applies; ' + SECRET_ROLLBACK }
            : { status: 'movable', reason: 'the sealed row of this core in the platform store (another value) applies: this line is used only if the row is removed' };
        }
        if (isDeepStrictEqual(coreRow.value, value)) return { status: 'removable', reason: 'equal to the row of this core in the platform store, which this core applies' };
        return { status: 'movable', reason: 'the row of this core in the platform store (another value) applies: this line is used only if the row is removed' };
      }
      if (isCoreKey(name)) return { status: 'floor', reason: 'the row of this core in the platform store is not applied (' + notApplied.detail + ')' };
    }
    if (isCoreKey(name)) {
      // A value no row may hold (e.g. a log level that hides warnings) stays a line of the files.
      const refused = valueErrors(name, value, 'core')?.[0] as { code?: unknown; message?: unknown } | undefined;
      if (refused?.code === 'VALUE_REFUSED' && secretOf(coreKeyDef(name)) == null) return { status: 'floor', reason: 'a row of this core may not hold this value: ' + String(refused.message) };
      if (secretOf(coreKeyDef(name)) != null) {
        return { status: 'movable', reason: 'the platform store can hold it sealed for this core (the portal\'s per-core settings, or bin/platform-config.js core set --secret / seed --with-secrets on this core)' };
      }
      return { status: 'movable', reason: 'the platform store can hold it for this core (the portal\'s per-core settings, or bin/platform-config.js core set)' };
    }
    const bootRequired = BOOT_REQUIRED_KEYS.includes(name);
    const row = rows.get(name);
    const MINIMUM = 'this line is this core\'s minimum (a platform store row laxer than it is not applied here): removing it drops this core\'s minimum';
    if (row != null && rowLoadable(name, row.value)) {
      const notApplied = rowsNotApplied != null ? rowsNotApplied.get(name) ?? null : rowNotApplied(config, row, settings);
      if (notApplied != null) return { status: 'floor', reason: 'the platform store row is not applied on this core (' + notApplied.detail + ')' };
      if (isSealed(row.value)) {
        return equalSecret(config, 'platform', name, row.value, value)
          ? { status: 'removable', reason: 'equal to the sealed platform store row (compared by fingerprint), which this core applies; ' + SECRET_ROLLBACK }
          : { status: 'movable', reason: 'the sealed platform store row (another value) applies: this line is used only if the row is removed' };
      }
      if (minimum) {
        return isDeepStrictEqual(row.value, value)
          ? { status: 'floor', reason: 'equal to the platform store row; ' + MINIMUM }
          : { status: 'floor', reason: 'the platform store row (stricter) applies; ' + MINIMUM };
      }
      if (isDeepStrictEqual(row.value, value)) {
        if (bootRequired) {
          return {
            status: 'removable',
            reason: 'equal to the platform store row, which this core applies; the boot checks require a value, which this core then takes ' +
              'from its boot cache or the store at boot: keep the line if this core may be downgraded, or its boot cache cleared while ' +
              'the platform store does not answer'
          };
        }
        return { status: 'removable', reason: 'equal to the platform store row, which this core applies' };
      }
      return { status: 'movable', reason: 'the platform store row (another value) applies: this line is used only if the row is removed' };
    }
    if (minimum) return { status: 'floor', reason: MINIMUM + ' (the platform store can hold the key for the other cores: bin/platform-config.js seed, or the portal)' };
    if (secretOf(keyDef(name)) != null) {
      return { status: 'movable', reason: 'the platform store can hold it sealed (the portal, or bin/platform-config.js set --secret / seed --with-secrets on a core\'s shell)' };
    }
    return {
      status: 'movable',
      reason: 'the platform store can hold it (bin/platform-config.js seed, or the portal)' +
        (bootRequired ? '; the boot checks require a value: once it is in the store, this core takes it from its boot cache or the store at boot' : '')
    };
  }
}

/** What a removable secret line says: an earlier release (a rollback) reads the line, not the sealed row. */
const SECRET_ROLLBACK = 'a release before secrets in the platform store does not read the row: keep the line until this core cannot be rolled back to one';

/** Whether the line's value of a secret equals the sealed row (by fingerprint, under this core's key of the family). */
function equalSecret (config: LocalConfig, family: 'platform' | 'core', key: string, sealed: { fp: string; kc?: string }, value: unknown): boolean {
  // Under the key that sealed the row (the previous root's while a change of root is in progress).
  const material = materialFor(openingKeys(family, config), sealed.kc);
  return material != null && fingerprintWith(material, key, value) === sealed.fp;
}

/** Why a key the store does not hold stays in the files. */
function floorReason (segments: string[]): string {
  let best: { score: number; reason: string } | null = null;
  for (const [pattern, reason] of Object.entries(NOT_IN_STORE)) {
    const score = matchScore(pattern.split('.'), segments);
    if (score >= 0 && (best == null || score > best.score)) best = { score, reason };
  }
  if (best != null) return best.reason;
  const rule = findRule(segments);
  if (rule?.scope === 'core') return 'set per core: stays in this core\'s files';
  return 'not a key the platform store holds in this release';
}
