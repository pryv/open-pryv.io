/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getLogger, PLATFORM_STORE_SCOPE, CORE_STORE_SCOPE, STORE_CACHE_SCOPE, STORE_SCOPES, isStoreScope } from '@pryv/boiler';
import { createValidator } from 'utils/src/jsonValidator.ts';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { SCHEMA, CORE_SCHEMA, isValidKeyName, floorRank, operatorValue, secretOf, earlyLocalCheck } from './schema.ts';
import type { KeyDef, SchemaMap } from './schema.ts';
import { configStoreSettings, isPinnedLocal, setSwitchSchemasForTests } from './localSwitch.ts';
import type { ConfigStoreSettings } from './localSwitch.ts';
import { isSealed, openWithAny, openingKeys, materialFor, sealingKey, seal, destinationOf, sameDestination, fingerprintWith, isEmptySecretValue, SecretKeyError } from './secrets.ts';
import type { SealedValue } from './secrets.ts';
import { noteKeyRootRow } from '../keys/keyRootGuard.ts';
import type { KeyRootKv } from '../keys/keyRootGuard.ts';

export { SCHEMA, CORE_SCHEMA, NOT_IN_STORE, NEVER_IN_STORE, APPLIES_AT, BOOT_REQUIRED_KEYS, SHIPPED_POLICY_DEFAULTS, isValidKeyName, floorRank, operatorValue, nearAnyOriginProblem, secretOf } from './schema.ts';
export { isSealed, isEmptySecretValue, secretView, localSecretView, openingKey, openingKeys, materialFor, sealingKey, coreSecretsKey, destinationOf, sharedSecretsKeyCores, SecretKeyError } from './secrets.ts';
export type { SealedValue, KeyProblem } from './secrets.ts';
export type { KeyDef, SchemaMap, AppliesAt, FloorOrder } from './schema.ts';
export { configStoreSettings, isPinnedLocal } from './localSwitch.ts';
export type { ConfigStoreSettings } from './localSwitch.ts';

/**
 * Platform-wide configuration held in the platform store.
 *
 * A key of `SCHEMA` with a row in the store reads the row's value on every
 * core; a key without a row reads the configuration files and the
 * environment as before. The rows are loaded into the `platform-store` scope
 * of the configuration (above the files, the environment and the test
 * scope), so every `config.get()` returns the store value with no change at
 * the call site. Nothing is written at upgrade: a key moves to the store by an
 * explicit write and goes back to the files when its row is deleted. The
 * object value of a key marked `replaces` replaces the files' value whole (an
 * atomic path of the scope); any other object value merges with it.
 *
 * Rows (platform KV, replicated to every core):
 *
 * | Key                          | Value                                       |
 * |------------------------------|---------------------------------------------|
 * | `platform-config/<key>`      | `{ value, updatedAt, updatedBy }`           |
 * | `platform-config-rev`        | revision (integer), bumped by every change  |
 * | `core-config-rev/<coreId>`   | `{ rev, at, bootRev?, hostBootRev? }`: the revision a core's processes loaded last; the revision its master had loaded when it forked its current workers (`bootRev`) and when it started (`hostBootRev`) |
 * | `platform-config-restart-rev`| `{ rev, hostRev }`: the revision of the last change of a key read at boot by the workers (`restart`) or by the master (`host-restart`) |
 * | `platform-config-history/<rev>` | `{ rev, at, updatedBy, changes: [{ key, before, after }] }`: the last HISTORY_MAX changes |
 *
 * Propagation: the process that writes reloads at once and tells the other
 * workers of its core (IPC, see `boot.ts`); every process polls the revision
 * each `platform.configPollSeconds` and reloads on a change.
 *
 * A row is not loaded on a core that ignores the store or pins the key to
 * its files (`platform.configStore`, see `localSwitch.ts`), nor where the
 * key's `localCheck` says the value cannot apply or its `crossCheck` finds a
 * problem: that core keeps its local value, the others load the row.
 *
 * `core-config-rev/<coreId>` is the last record any process of the core
 * wrote: it says which cores did not load the current revision, not that
 * every process of a core reloaded. Which cores need a restart is told by
 * `bootRev` / `hostBootRev` against `platform-config-restart-rev`
 * (`restartPending`).
 *
 * History: each change (set, unset, seed) is recorded under its revision
 * with the values before and after (`{ value }`, or for a sensitive key
 * `{ set: true, fingerprint? }`, which cannot be reverted; null: no row).
 * A change whose revision could not be bumped is not recorded.
 *
 * Rows of one core (per-core keys, `CORE_SCHEMA`, and the platform keys
 * marked `perCore`), written through that core only (coreRows.ts):
 *
 * | Key                                      | Value                          |
 * |------------------------------------------|--------------------------------|
 * | `core-config/<coreId>/<key>`             | `{ value, updatedAt, updatedBy }` |
 * | `core-config-restart-rev/<coreId>`       | `{ rev, hostRev }`: as `platform-config-restart-rev`, for that core |
 * | `core-config-history/<coreId>/<rev>`     | `{ rev, at, updatedBy, coreId, changes }`: the last HISTORY_MAX changes of that core |
 *
 * They share `platform-config-rev` (a write bumps it: every core reloads,
 * `ifRev`, the poll and `coresBehind` stay as they are). A core loads its
 * own rows into the `core-store` scope, above the platform rows: a row of
 * this core wins over the platform row, which wins over the files; each is
 * judged on its own (ignore, pin, floor, local and cross checks), the
 * cross-checks of this core's rows on the files with the platform rows
 * applied. Their restart revisions and history have rows of their own: a
 * core of an earlier release never reads them.
 */

export const ROW_PREFIX = 'platform-config/';
export const REV_KEY = 'platform-config-rev';
export const CORE_REV_PREFIX = 'core-config-rev/';
export const RESTART_REV_KEY = 'platform-config-restart-rev';
export const HISTORY_PREFIX = 'platform-config-history/';
export const CORE_ROW_PREFIX = 'core-config/';
export const CORE_RESTART_REV_PREFIX = 'core-config-restart-rev/';
export const CORE_HISTORY_PREFIX = 'core-config-history/';
/** Changes kept in the history (the oldest are removed); per core for the rows of a core. */
export const HISTORY_MAX = 100;
export const SOURCE_LABEL = 'platform-db';
/** The source of a value a row of this core gives. */
export const CORE_SOURCE_LABEL = 'core-db';
const DEFAULT_POLL_SECONDS = 15;
const MAX_POLL_SECONDS = 3600;
const UPDATE_ATTEMPTS = 8;
/** Waits between the attempts to bump the revision once a row landed. */
const BUMP_RETRY_DELAYS_MS = [50, 250, 1000];
/** The periodic check reloads unconditionally every this many checks (a missed bump heals). */
const DEFAULT_FULL_RELOAD_EVERY = 20;

export type KvStore = Pick<PlatformDB,
  'getPlatformKv' | 'setPlatformKv' | 'setPlatformKvIfAbsent' | 'replacePlatformKvIfValue' | 'listPlatformKvEntries'>;

/** What the module reads from the configuration (a boiler `Config`). */
export type ScopedConfig = {
  get (key: string): unknown;
  getLocal (key: string): unknown;
  /** `atomicPaths`: the paths whose value in the scope replaces the lower scopes' one whole (`KeyDef.replaces`). */
  replaceScopeConfig (scope: string, configObject: Record<string, unknown>, opts?: { atomicPaths?: string[] }): void;
  /** The scope a value comes from (without `skipScope`, a scope or a list of scopes); absent: not known. */
  getScopeAndValue? (key: string, skipScope?: string | readonly string[]): { scope: string; value: unknown } | null;
};

export type UpdatedBy = { kind: 'session' | 'admin-key' | 'setup' | 'cli'; userId?: string; coreId: string };
/**
 * A row. For a secret key (`KeyDef.secret`) `value` is the sealed object as
 * stored, except in the rows a load applied, where `value` is the opened value
 * and `stored` the sealed object (kept for the boot cache, never serialized).
 */
export type Entry = { key: string; value: unknown; updatedAt: number; updatedBy: UpdatedBy; stored?: unknown };

const UPDATED_BY_KINDS: ReadonlySet<string> = new Set(['session', 'admin-key', 'setup', 'cli']);

export class UnknownKeyError extends Error {
  key: string;
  constructor (key: string) {
    super(`"${String(key)}" is not a platform configuration key the platform store may hold`);
    this.name = 'UnknownKeyError';
    this.key = key;
  }
}

export class InvalidValueError extends Error {
  key: string;
  errors: unknown[];
  constructor (key: string, errors: unknown[]) {
    super(`invalid value for the platform configuration key "${key}"`);
    this.name = 'InvalidValueError';
    this.key = key;
    this.errors = errors;
  }
}

/** A write made with `ifRev` while the platform revision (or the key's row) moved since. */
export class RevisionMovedError extends Error {
  rev: number;
  constructor (rev: number) {
    super(`the platform configuration changed since revision given (now ${rev}): reload and retry`);
    this.name = 'RevisionMovedError';
    this.rev = rev;
  }
}

/** A write that would replace or delete the row in force of a key that only lengthens (`KeyDef.lengthenOnly`). */
export class LengthenOnlyError extends Error {
  key: string;
  current: unknown;
  constructor (key: string, current: unknown, reason: string) {
    super(`"${key}": ${reason}`);
    this.name = 'LengthenOnlyError';
    this.key = key;
    this.current = current;
  }
}

/**
 * Why replacing the row of `key` holding `current` (undefined: no row) by
 * `next` (undefined: deleting it) is refused, or null (`KeyDef.lengthenOnly`).
 */
export function lengthenOnlyRefusal (key: string, current: unknown, next: unknown): string | null {
  const check = keyDef(key)?.lengthenOnly;
  return check == null ? null : check(current, next);
}

function assertLengthens (key: string, currentRaw: string | null, next: unknown): void {
  const row = parseRow(key, currentRaw);
  if (row == null) return;
  const why = lengthenOnlyRefusal(key, row.value, next);
  if (why != null) throw new LengthenOnlyError(key, row.value, why);
}

export class ConcurrentChangeError extends Error {
  constructor (key: string) {
    super(`the platform store row ${key} kept changing under this update: retry`);
    this.name = 'ConcurrentChangeError';
  }
}

const logger = getLogger('platform-config');
const validator = createValidator();

// ---------------------------------------------------------------- schema

let activeSchema: SchemaMap = SCHEMA;

/** The keys the store may hold (SCHEMA, unless a test replaced it). */
export function schema (): SchemaMap {
  return activeSchema;
}

/** Tests only: replace the schema (null puts SCHEMA back). */
export function setSchemaForTests (s: SchemaMap | null): void {
  activeSchema = s ?? SCHEMA;
  setSwitchSchemasForTests(activeSchema, activeCoreSchema);
}

export function keyDef (key: string): KeyDef | null {
  return Object.prototype.hasOwnProperty.call(activeSchema, key) ? activeSchema[key] : null;
}

let activeCoreSchema: SchemaMap = CORE_SCHEMA;

/** The per-core keys (CORE_SCHEMA, unless a test replaced it). */
export function coreSchema (): SchemaMap {
  return activeCoreSchema;
}

/** Tests only: replace the per-core schema (null puts CORE_SCHEMA back). */
export function setCoreSchemaForTests (s: SchemaMap | null): void {
  activeCoreSchema = s ?? CORE_SCHEMA;
  setSwitchSchemasForTests(activeSchema, activeCoreSchema);
}

/** A key of the per-core schema (no platform row may hold it), or null. */
export function isCoreKey (key: string): boolean {
  return Object.prototype.hasOwnProperty.call(activeCoreSchema, key);
}

/**
 * The definition of a key a row of a core may hold: a per-core key, or a
 * platform key marked `perCore`; null for any other key.
 */
export function coreKeyDef (key: string): KeyDef | null {
  if (isCoreKey(key)) return activeCoreSchema[key];
  const def = keyDef(key);
  return def?.perCore === true ? def : null;
}

/** The keys a row of a core may hold, sorted. */
export function coreRowKeys (): string[] {
  const keys = new Set(Object.keys(activeCoreSchema));
  for (const [key, def] of Object.entries(activeSchema)) if (def.perCore === true) keys.add(key);
  return [...keys].sort();
}

/** The two families of rows: of the platform, of one core. */
export type Family = 'platform' | 'core';

/**
 * The secret keys whose stored credential a write of the destination key
 * `destKey` in `family` moves (`KeyDef.secret.boundTo`): for a platform row,
 * the platform secrets bound to it, and for those marked `perCore` also their
 * override rows of this core (family `core`); for a row of a core, the keys a
 * row of a core may hold that are bound to it. Each pair names a row this
 * core may remove; the platform secrets a row of a core moves only on this
 * core are not listed (they are not this core's to remove).
 */
export function boundSecretKeys (family: Family, destKey: string): Array<{ family: Family; key: string }> {
  const out: Array<{ family: Family; key: string }> = [];
  if (family === 'platform') {
    for (const [key, def] of Object.entries(activeSchema).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      if (secretOf(def)?.boundTo.includes(destKey) !== true) continue;
      out.push({ family: 'platform', key });
      if (def.perCore === true) out.push({ family: 'core', key });
    }
    return out;
  }
  for (const key of coreRowKeys()) {
    if (secretOf(coreKeyDef(key))?.boundTo.includes(destKey) === true) out.push({ family: 'core', key });
  }
  return out;
}

/**
 * The platform secrets bound to `destKey` whose platform row a row of this
 * core for `destKey` would leave unapplied on this core (`secret-destination`),
 * without removing it: only when `destKey` may be a row of a core.
 */
export function platformSecretsBoundTo (destKey: string): string[] {
  if (coreKeyDef(destKey) == null) return [];
  return Object.keys(activeSchema).filter((key) => secretOf(activeSchema[key])?.boundTo.includes(destKey) === true).sort();
}

/** The definition of `key` in a family's rows. */
export function defOf (family: Family, key: string): KeyDef | null {
  return family === 'core' ? coreKeyDef(key) : keyDef(key);
}

/** A core id in the keys of the platform store (`core-config/<coreId>/<key>`...). */
const STORE_CORE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** The pattern a core id must match for the rows of that core (as a text, for messages). */
export const STORE_CORE_ID_PATTERN = STORE_CORE_ID_RE.source;

/** A core id as the platform names it (`[A-Za-z0-9._-]`, 1 to 128). */
export function isValidCoreId (coreId: unknown): coreId is string {
  return typeof coreId === 'string' && STORE_CORE_ID_RE.test(coreId);
}

/**
 * Why the rows of this core do not apply on a core whose `core.id` is
 * `coreId`, or null when they do. The boot's validation refuses a `core.id`
 * off the core id grammar (a stricter one); this is the store's own check,
 * for a process that runs without that validation. Says the setting and the
 * pattern, never another configuration value.
 */
export function coreIdRowsProblem (coreId: unknown): string | null {
  if (isValidCoreId(coreId)) return null;
  const shown = typeof coreId === 'string' ? JSON.stringify(coreId.length > 64 ? coreId.slice(0, 64) + '...' : coreId) : '(not a string)';
  return `core.id ${shown} does not match ${STORE_CORE_ID_PATTERN}: the rows of this core in the platform store ` +
    '(core-config/<coreId>/<key>) are not applied on this core, and cannot be read or written through it';
}

/** The configuration path of a key (`service.name` → `service:name`). */
export function configPath (key: string): string {
  return key.split('.').join(':');
}

/** The schema errors of `value` for `key`, or null when it is valid. */
export function valueErrors (key: string, value: unknown, family: Family = 'platform'): unknown[] | null {
  const def = defOf(family, key);
  if (def == null) throw new UnknownKeyError(key);
  if (value === undefined) return [{ code: 'VALUE_MISSING', message: 'a value is required', path: '#' }];
  if (validator.validate(value, def.schema) !== true) return validator.getLastErrors() ?? [];
  const problem = def.valueCheck?.(value) ?? null;
  return problem == null ? null : [{ code: 'VALUE_REFUSED', message: problem, path: '#' }];
}

/**
 * The places of a secret's refused value (`valueErrors`), never the value:
 * each path cut at its first segment the key's schema does not declare (a
 * property name the caller typed, such as a header name, may be a credential
 * typed in the wrong field). Distinct, at most 50.
 */
export function secretErrorPaths (def: KeyDef | null | undefined, errors: unknown[]): string[] {
  const out = new Set<string>();
  for (const e of errors) {
    const raw = (e as { path?: unknown })?.path;
    if (typeof raw !== 'string') continue;
    const kept: string[] = [];
    let node: unknown = def?.schema;
    for (const seg of raw.replace(/^#/, '').split('/').filter((s) => s !== '')) {
      const n = node as { properties?: Record<string, unknown>; items?: unknown } | null | undefined;
      let next: unknown;
      if (n?.properties != null && Object.prototype.hasOwnProperty.call(n.properties, seg)) next = n.properties[seg];
      else if (n?.items != null && typeof n.items === 'object' && /^\d{1,6}$/.test(seg)) next = n.items;
      if (next == null) break;
      kept.push(seg);
      node = next;
    }
    out.add('#' + kept.map((s) => '/' + s).join(''));
    if (out.size >= 50) break;
  }
  return [...out];
}

export function checkUpdatedBy (by: UpdatedBy): UpdatedBy {
  if (by == null || !UPDATED_BY_KINDS.has(by.kind) || typeof by.coreId !== 'string' || by.coreId === '') {
    throw new Error('updatedBy must be { kind: session | admin-key | setup | cli, userId?, coreId }');
  }
  const out: UpdatedBy = { kind: by.kind, coreId: by.coreId };
  if (by.userId != null) out.userId = String(by.userId);
  return out;
}

// ---------------------------------------------------------------- rows

/** What a row's `updatedBy` reads as when it is not of the shape written here. */
const UNKNOWN_WRITER: Readonly<UpdatedBy> = Object.freeze({ kind: 'cli', coreId: 'unknown' });
const WRITER_FIELD_MAX = 200;

/**
 * The `updatedBy` of a stored row, shape-checked: it is answered to the
 * administrators and a row may have been written by another process (or a
 * release) straight into the store. Anything else than
 * `{ kind, coreId, userId? }` with short texts reads as `UNKNOWN_WRITER`.
 */
function parseUpdatedBy (raw: unknown): UpdatedBy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return { ...UNKNOWN_WRITER };
  const by = raw as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= WRITER_FIELD_MAX;
  if (typeof by.kind !== 'string' || !UPDATED_BY_KINDS.has(by.kind) || !text(by.coreId)) return { ...UNKNOWN_WRITER };
  if (by.userId != null && !text(by.userId)) return { ...UNKNOWN_WRITER };
  const out: UpdatedBy = { kind: by.kind as UpdatedBy['kind'], coreId: by.coreId };
  if (by.userId != null) out.userId = by.userId as string;
  return out;
}

/** A row as stored, or null when it is malformed. */
export function parseRow (key: string, raw: string | null): Entry | null {
  if (raw == null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (v == null || typeof v !== 'object' || Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, 'value')) return null;
  const row = v as Record<string, unknown>;
  return {
    key,
    value: row.value,
    updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
    updatedBy: parseUpdatedBy(row.updatedBy)
  };
}

export function serialize (entry: Entry): string {
  return JSON.stringify({ value: entry.value, updatedAt: entry.updatedAt, updatedBy: entry.updatedBy });
}

/** Every well-formed row of the family, schema or not, sorted by key. */
export async function listEntries (db: KvStore): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const { key, value } of await db.listPlatformKvEntries(ROW_PREFIX)) {
    const name = key.slice(ROW_PREFIX.length);
    const entry = parseRow(name, value);
    if (entry != null) out.push(entry);
  }
  return out.sort(byKey);
}

/**
 * The platform KV entries whose key starts with `prefix`, that prefix only:
 * the store's prefix listing reads `_` and `%` as wildcards, and a core id may
 * hold `_` (`core-config/a_b/` would also list `core-config/aXb/`).
 */
export async function listExactPrefix (db: Pick<KvStore, 'listPlatformKvEntries'>, prefix: string): Promise<Array<{ key: string; value: string }>> {
  return (await db.listPlatformKvEntries(prefix)).filter((e) => e.key.startsWith(prefix));
}

/** The prefix of the rows of `coreId`. */
export function coreRowPrefix (coreId: string): string {
  if (!isValidCoreId(coreId)) throw new Error(`"${String(coreId)}" is not a core id`);
  return CORE_ROW_PREFIX + coreId + '/';
}

/** Every well-formed row of the core `coreId`, schema or not, sorted by key (a malformed key name left out). */
export async function listCoreEntries (db: Pick<KvStore, 'listPlatformKvEntries'>, coreId: string): Promise<Entry[]> {
  const prefix = coreRowPrefix(coreId);
  const out: Entry[] = [];
  for (const { key, value } of await listExactPrefix(db, prefix)) {
    const name = key.slice(prefix.length);
    if (!isValidKeyName(name)) continue;
    const entry = parseRow(name, value);
    if (entry != null) out.push(entry);
  }
  return out.sort(byKey);
}

export async function getCoreEntry (db: Pick<KvStore, 'getPlatformKv'>, coreId: string, key: string): Promise<Entry | null> {
  if (!isValidKeyName(key)) return null;
  return parseRow(key, await db.getPlatformKv(coreRowPrefix(coreId) + key));
}

function byKey (a: Entry, b: Entry): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export async function getEntry (db: KvStore, key: string): Promise<Entry | null> {
  if (!isValidKeyName(key)) return null;
  return parseRow(key, await db.getPlatformKv(ROW_PREFIX + key));
}

/** The revision of the family: 0 when nothing was ever written. */
export async function currentRev (db: KvStore): Promise<number> {
  const raw = await db.getPlatformKv(REV_KEY);
  const n = raw == null ? 0 : Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Compare-and-set loop over one row (insert-if-absent when missing, delete with null). */
export async function casUpdate (db: KvStore, key: string, next: (raw: string | null) => string | null): Promise<{ before: string | null; after: string | null }> {
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
    const raw = await db.getPlatformKv(key);
    const out = next(raw);
    if (out === raw) return { before: raw, after: raw };
    const written = raw == null
      ? (out == null ? true : await db.setPlatformKvIfAbsent(key, out))
      : await db.replacePlatformKvIfValue(key, raw, out);
    if (written) return { before: raw, after: out };
  }
  throw new ConcurrentChangeError(key);
}

/**
 * One row update made on what the writer saw: without `ifRev`, the
 * compare-and-set loop; with it, the row is read, then the revision: a
 * revision other than `ifRev`, or a row that changes before the single
 * compare-and-set, throws RevisionMovedError. (A writer whose row landed
 * but whose bump did not yet can pass unnoticed: the window of one store
 * write.)
 */
export async function updateRow (db: KvStore, key: string, next: (raw: string | null) => string | null, ifRev?: number): Promise<{ before: string | null; after: string | null }> {
  if (ifRev == null) return await casUpdate(db, key, next);
  const raw = await db.getPlatformKv(key);
  const rev = await currentRev(db);
  if (rev !== ifRev) throw new RevisionMovedError(rev);
  const out = next(raw);
  if (out === raw) return { before: raw, after: raw };
  const written = raw == null
    ? (out == null ? true : await db.setPlatformKvIfAbsent(key, out))
    : await db.replacePlatformKvIfValue(key, raw, out);
  if (!written) throw new RevisionMovedError(await currentRev(db));
  return { before: raw, after: out };
}

async function bumpRev (db: KvStore): Promise<number> {
  const { after } = await casUpdate(db, REV_KEY, (raw) => {
    const n = raw == null ? 0 : Number.parseInt(raw, 10);
    return String((Number.isSafeInteger(n) && n > 0 ? n : 0) + 1);
  });
  return Number.parseInt(after as string, 10);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Once a row landed: bumps the revision, retried with back-off. A failure is
 * logged and never thrown (the change is made; every process picks it up at
 * its next full reload, see startPolling). Answers the new revision, or the
 * current one read back (0 if unreadable) when the bump failed.
 */
export async function bumpRevAfterWrite (db: KvStore, what: string): Promise<{ rev: number; revBumped: boolean }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { rev: await bumpRev(db), revBumped: true };
    } catch (err) {
      if (attempt >= BUMP_RETRY_DELAYS_MS.length) {
        logger.error(`[platform-config-rev] ${what} written, but the revision was not bumped (${(err as Error).message}): processes load it at their next full reload`);
        break;
      }
      await sleep(BUMP_RETRY_DELAYS_MS[attempt]);
    }
  }
  let rev = 0;
  try { rev = await currentRev(db); } catch { /* answered as 0 */ }
  return { rev, revBumped: false };
}

/**
 * Writes the value of a key of the schema (validated, compare-and-set) and
 * bumps the revision. Throws UnknownKeyError, InvalidValueError, or a store
 * error when the row itself was not written; once the row is written it
 * answers (`revBumped: false` when the revision could not be bumped).
 * `ifRev`: written only while the platform revision is that one
 * (RevisionMovedError otherwise).
 */
export async function setEntry (db: KvStore, key: string, value: unknown, by: UpdatedBy, opts: WriteOptions = {}): Promise<{ before: Entry | null; after: Entry; rev: number; revBumped: boolean }> {
  if (!isValidKeyName(key) || keyDef(key) == null) throw new UnknownKeyError(key);
  const { stored, updatedAt } = prepareWrite('platform', key, value, opts);
  const after: Entry = { key, value: stored, updatedAt, updatedBy: checkUpdatedBy(by) };
  const raw = serialize(after);
  // The value the row holds already: nothing written, no revision, no
  // history entry, no restart asked (the row keeps its writer and time).
  const done = await updateRow(db, ROW_PREFIX + key, (current) => {
    const row = parseRow(key, current);
    if (row != null && sameStored(row.value, stored, row.updatedAt)) return current;
    // Checked on the row as this compare-and-set finds it.
    if (opts.allowShortening !== true) assertLengthens(key, current, value);
    return raw;
  }, opts.ifRev);
  const before = parseRow(key, done.before);
  if (done.after === done.before && before != null) return { before, after: before, rev: await currentRev(db), revBumped: false };
  const bumped = await bumpRevAfterWrite(db, `row "${key}"`);
  await afterChange(db, bumped, after.updatedBy, [{ key, before, after }], opts);
  return { before, after, ...bumped };
}

/**
 * The value a write of `key` stores and the row's time: `value` checked by
 * its schema (InvalidValueError), sealed for a secret key (`opts.seal`); or,
 * with `opts.asSealed` (an import), a sealed value of a secret key written as
 * it is, at the time it was sealed (its authenticated data names it).
 */
export function prepareWrite (family: Family, key: string, value: unknown, opts: Pick<WriteOptions, 'seal' | 'asSealed'>): { stored: unknown; updatedAt: number } {
  if (opts.asSealed === true) {
    if (secretOf(defOf(family, key)) == null || !isSealed(value)) {
      throw new InvalidValueError(key, [{ code: 'SEALED_REFUSED', message: 'only a sealed value of a secret key is written as it is', path: '#' }]);
    }
    return { stored: value, updatedAt: value.at };
  }
  const errors = valueErrors(key, value, family);
  if (errors != null) throw new InvalidValueError(key, errors);
  const updatedAt = Date.now();
  return { stored: storedValue(family, key, value, updatedAt, opts), updatedAt };
}

/**
 * What a row of `key` stores for `value` written at `at`: the value, or for a
 * secret key the value sealed by `opts.seal` (SecretKeyError without one).
 */
export function storedValue (family: Family, key: string, value: unknown, at: number, opts: Pick<WriteOptions, 'seal'>): unknown {
  if (secretOf(defOf(family, key)) == null) return value;
  if (opts.seal == null) throw new SecretKeyError({ id: family === 'core' ? 'core-secrets-key-missing' : 'platform-config-key-root-unset', message: `"${key}" is a secret: it is written sealed only` });
  return opts.seal(key, value, at);
}

/**
 * Whether a row holding `current` already holds `next` (no write then): equal
 * values. A sealed value is always written again unless it is the very same
 * object (an import of the same export): a row in place may not open (damaged,
 * sealed for another row or another time), and entering the same credential
 * again is the remedy, so a fresh seal is never skipped on its fingerprint.
 * `rowAt`: the `updatedAt` of the row holding `current`; the very same sealed
 * object is still written again when the row's time is not the one it was
 * sealed at (a row whose time was changed in the store reads
 * `secret-damaged`; the import of its export repairs it).
 */
export function sameStored (current: unknown, next: unknown, rowAt?: number): boolean {
  if (!isDeepStrictEqual(current, next)) return false;
  return !(isSealed(next) && rowAt !== undefined && rowAt !== next.at);
}

/**
 * Whether a write of `next` over `current` changes what the row shows (the
 * audit's `changed`): equal values, or for sealed values the same
 * fingerprint, key and destination (two seals of one value differ by their
 * nonce and time).
 */
export function sameShown (current: unknown, next: unknown): boolean {
  if (isSealed(current) && isSealed(next)) return current.fp === next.fp && current.kc === next.kc && current.dest === next.dest;
  return isDeepStrictEqual(current, next);
}

/**
 * The sealer of the secret writes of `family` through this core (of
 * `coreId` for a row of a core): the destination of a key bound to one
 * (`KeyDef.secret.boundTo`) is read with `read` (default: this core's
 * configuration as loaded). Throws SecretKeyError when this core cannot seal.
 */
export function writeSealer (family: Family, coreId: string, config: Pick<ScopedConfig, 'get' | 'getLocal'>,
  read: (path: string) => unknown = (p) => config.get(p)): (key: string, value: unknown, at: number) => SealedValue {
  return (key, value, at) => {
    const k = sealingKey(family, config);
    if ('problem' in k) throw new SecretKeyError(k.problem);
    const bound = secretOf(defOf(family, key))?.boundTo ?? [];
    return seal(family, coreId, key, value, at, k.material, bound.length > 0 ? destinationOf(bound, read) : undefined);
  };
}

/** What a write may be given besides its value. */
export type WriteOptions = {
  /**
   * Seals the value of a secret key (`KeyDef.secret`) for its row, given the
   * row's time (`writeSealer`). A write of a secret key without it throws
   * SecretKeyError; a seed skips the secret keys.
   */
  seal?: (key: string, value: unknown, at: number) => SealedValue;
  /**
   * The value is a sealed object of a secret key, written as it is (an
   * import of an export): `bin/platform-config.js import` only.
   */
  asSealed?: boolean;
  /** Written only while the platform revision is this one (RevisionMovedError otherwise). */
  ifRev?: number;
  /** The keyed fingerprint of a sensitive key's value, for the history (null: none can be computed). */
  fingerprint?: (key: string, value: unknown) => string | null;
  /**
   * Lets the write lower or delete the row of a key that only lengthens
   * (`KeyDef.lengthenOnly`). Set by `bin/platform-config.js
   * --shorten-ledger-retention` only (a core's shell, the trust of its
   * files), never by an API method.
   */
  allowShortening?: boolean;
};

// ---------------------------------------------------------------- history and restarts

/** A value as the history keeps it: itself, or for a sensitive key its fingerprint; null: no row. */
export type HistoryValue = { value: unknown } | { set: true; fingerprint?: string } | null;
export type HistoryChange = { key: string; before: HistoryValue; after: HistoryValue };
export type HistoryEntry = { rev: number; at: number; updatedBy: UpdatedBy; changes: HistoryChange[] };

const REV_DIGITS = 12;

function historyKey (rev: number): string {
  return HISTORY_PREFIX + String(rev).padStart(REV_DIGITS, '0');
}

/** A value as the history keeps it; a key this release does not know is kept as a sensitive one (a later release may mark it so). */
export function historyValue (key: string, entry: Entry | null, opts: WriteOptions, def: KeyDef | null = keyDef(key)): HistoryValue {
  if (entry == null) return null;
  // A sealed value (a secret key, or one a later release seals): its fingerprint, never the envelope.
  if (isSealed(entry.value)) return { set: true, fingerprint: entry.value.fp };
  if (def != null && def.sensitive !== true) return { value: entry.value };
  let fp: string | null = null;
  try { fp = opts.fingerprint?.(key, entry.value) ?? null; } catch { /* presence only */ }
  return fp != null ? { set: true, fingerprint: fp } : { set: true };
}

/**
 * A recorded value as a reader is given it, by the key's CURRENT definition
 * (`def`; null: a key this release does not know). The history masks a value
 * when the change is written; an entry kept in clear for a key that is now
 * sensitive or secret is given as its keyed fingerprint (as `historyValue`
 * records it), one of a key this release does not know only says that it was
 * set, and a sealed value its fingerprint. A masked change is not revertible
 * (`revertProblem`).
 */
export function historyReadValue (key: string, v: HistoryValue, def: KeyDef | null, fingerprint?: WriteOptions['fingerprint']): HistoryValue {
  if (v == null || !('value' in v)) return v;
  if (isSealed(v.value)) return { set: true, fingerprint: v.value.fp };
  if (def == null) return { set: true };
  if (def.sensitive !== true && secretOf(def) == null) return v;
  let fp: string | null = null;
  try { fp = fingerprint?.(key, v.value) ?? null; } catch { /* presence only */ }
  return fp != null ? { set: true, fingerprint: fp } : { set: true };
}

/** A recorded change as a reader is given it (`historyReadValue` on both sides). */
export function historyReadChange (change: HistoryChange, def: KeyDef | null, fingerprint?: WriteOptions['fingerprint']): HistoryChange {
  return {
    key: change.key,
    before: historyReadValue(change.key, change.before, def, fingerprint),
    after: historyReadValue(change.key, change.after, def, fingerprint)
  };
}

/** The keys whose change waits for a restart: of the workers (`rev`) or of the service on the host (`hostRev`). */
export function restartKind (key: string, family: Family = 'platform'): 'rev' | 'hostRev' | null {
  const appliesAt = defOf(family, key)?.appliesAt;
  return appliesAt === 'restart' ? 'rev' : appliesAt === 'host-restart' ? 'hostRev' : null;
}

/** `platform-config-restart-rev`: zeros when never written or malformed. */
export async function restartRevs (db: KvStore): Promise<{ rev: number; hostRev: number }> {
  return parseRestartRevs(await db.getPlatformKv(RESTART_REV_KEY));
}

export function parseRestartRevs (raw: string | null): { rev: number; hostRev: number } {
  try {
    const v = JSON.parse(raw ?? 'null');
    const n = (x: unknown) => Number.isSafeInteger(x) && (x as number) > 0 ? x as number : 0;
    return v != null && typeof v === 'object' ? { rev: n(v.rev), hostRev: n(v.hostRev) } : { rev: 0, hostRev: 0 };
  } catch {
    return { rev: 0, hostRev: 0 };
  }
}

/**
 * Once rows changed and the revision was bumped: records the change in the
 * history (the oldest beyond HISTORY_MAX removed) and, for a key read at
 * boot, the revision a restart must reach. Never throws (the change is made):
 * a failure is logged. Exported for the writers of this module only
 * (sealedUpdate.ts). `restart: false`: the value is the same (a row sealed
 * again under another key), no restart is asked.
 */
export async function afterChange (db: KvStore, bumped: { rev: number; revBumped: boolean }, by: UpdatedBy,
  changes: Array<{ key: string; before: Entry | null; after: Entry | null }>, opts: WriteOptions, restart = true): Promise<void> {
  if (changes.length === 0) return;
  // Without a bump the change has no revision of its own: not in the history,
  // but a key read at boot still asks a restart (to the revision after the
  // last one read, which every core is below).
  const rev = bumped.revBumped ? bumped.rev : bumped.rev + 1;
  try {
    const kinds = new Set(restart ? changes.map((c) => restartKind(c.key)).filter((k) => k != null) : []);
    if (kinds.size > 0) {
      await casUpdate(db, RESTART_REV_KEY, (raw) => {
        const current = parseRestartRevs(raw);
        const next = { rev: kinds.has('rev') ? Math.max(current.rev, rev) : current.rev, hostRev: kinds.has('hostRev') ? Math.max(current.hostRev, rev) : current.hostRev };
        return JSON.stringify(next);
      });
    }
  } catch (err) {
    logger.error(`[platform-config-restart] revision ${rev} changed a key read at boot, but the restart revision was not recorded (${(err as Error).message}): restart the cores`);
  }
  if (!bumped.revBumped) return;
  try {
    const entry: HistoryEntry = {
      rev,
      at: Date.now(),
      updatedBy: by,
      changes: changes.map((c) => ({ key: c.key, before: historyValue(c.key, c.before, opts), after: historyValue(c.key, c.after, opts) }))
    };
    await db.setPlatformKv(historyKey(rev), JSON.stringify(entry));
    const rows = (await db.listPlatformKvEntries(HISTORY_PREFIX)).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const old of rows.slice(0, Math.max(0, rows.length - HISTORY_MAX))) await db.replacePlatformKvIfValue(old.key, old.value, null);
  } catch (err) {
    logger.warn(`[platform-config-history] revision ${rev} not recorded in the history: ${(err as Error).message}`);
  }
}

function parseHistoryValue (v: unknown): HistoryValue {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.set === true) return typeof o.fingerprint === 'string' ? { set: true, fingerprint: o.fingerprint } : { set: true };
  return Object.prototype.hasOwnProperty.call(o, 'value') ? { value: o.value } : null;
}

export function parseHistoryRow (raw: string): HistoryEntry | null {
  try {
    const v = JSON.parse(raw);
    if (v == null || !Number.isSafeInteger(v.rev) || !Array.isArray(v.changes)) return null;
    const changes: HistoryChange[] = [];
    for (const c of v.changes) {
      if (c == null || !isValidKeyName(c.key)) return null;
      changes.push({ key: c.key, before: parseHistoryValue(c.before), after: parseHistoryValue(c.after) });
    }
    return { rev: v.rev, at: typeof v.at === 'number' ? v.at : 0, updatedBy: parseUpdatedBy(v.updatedBy), changes };
  } catch {
    return null;
  }
}

/** The recorded changes, newest first (malformed rows left out). */
export async function listHistory (db: KvStore): Promise<HistoryEntry[]> {
  const out: HistoryEntry[] = [];
  for (const { value } of await db.listPlatformKvEntries(HISTORY_PREFIX)) {
    const entry = parseHistoryRow(value);
    if (entry != null) out.push(entry);
  }
  return out.sort((a, b) => b.rev - a.rev);
}

export async function getHistory (db: KvStore, rev: number): Promise<HistoryEntry | null> {
  if (!Number.isSafeInteger(rev) || rev <= 0) return null;
  const raw = await db.getPlatformKv(historyKey(rev));
  return raw == null ? null : parseHistoryRow(raw);
}

/**
 * Why a change of the history cannot be reverted, or null: a sensitive
 * value (kept as a fingerprint), a key this release does not know, or a row
 * that changed since (`current`, the row now, is no longer the change's
 * `after`). Reverting writes `before` (or removes the row when it is null).
 */
export function revertProblem (change: HistoryChange, current: Pick<Entry, 'value'> | null): string | null {
  if (keyDef(change.key) == null) return 'not a key of this release';
  if ((change.before != null && !('value' in change.before)) || (change.after != null && !('value' in change.after))) {
    return 'a sensitive value: its history keeps a fingerprint only';
  }
  const now: HistoryValue = current == null ? null : { value: current.value };
  if (!isDeepStrictEqual(now, change.after)) return 'changed since: revert the later changes first, or write the value';
  return null;
}

/**
 * Records the revision this core's master had loaded when it forked its
 * workers (`bootRev`, at its start and after a restart of its workers) and,
 * at its start, `hostBootRev`. Merged into `core-config-rev/<coreId>`.
 */
export async function recordBoot (db: KvStore, coreId: string, rev: number, host: boolean): Promise<void> {
  await recordBootRevs(db, coreId, host ? { bootRev: rev, hostBootRev: rev } : { bootRev: rev });
}

/**
 * Sets the boot revisions given (0: the processes started on their files'
 * values, the store did not answer) in `core-config-rev/<coreId>`.
 */
export async function recordBootRevs (db: KvStore, coreId: string, revs: { bootRev?: number; hostBootRev?: number }): Promise<void> {
  await casUpdate(db, CORE_REV_PREFIX + coreId, (raw) => {
    const row = parseCoreRow(raw) ?? { rev: revs.bootRev ?? revs.hostBootRev ?? 0, at: Date.now() };
    if (revs.bootRev != null) row.bootRev = revs.bootRev;
    if (revs.hostBootRev != null) row.hostBootRev = revs.hostBootRev;
    return JSON.stringify(row);
  });
}

type CoreRow = { rev: number; at: number; bootRev?: number; hostBootRev?: number };

function parseCoreRow (raw: string | null): CoreRow | null {
  try {
    const v = JSON.parse(raw ?? 'null');
    if (v == null || typeof v !== 'object' || !Number.isSafeInteger(v.rev)) return null;
    const row: CoreRow = { rev: v.rev, at: typeof v.at === 'number' ? v.at : 0 };
    if (Number.isSafeInteger(v.bootRev)) row.bootRev = v.bootRev;
    if (Number.isSafeInteger(v.hostBootRev)) row.hostBootRev = v.hostBootRev;
    return row;
  } catch {
    return null;
  }
}

/**
 * The cores of `coreIds` that need a restart for a change of a key read at
 * boot: of their workers (`workers`: `bootRev` below the restart revision)
 * or of the service on their host (`host`: `hostBootRev` below the host
 * restart revision). A core that recorded none (an earlier release) is
 * listed once such a change exists. The restart revisions of a core are the
 * higher of the platform's and of its own rows' (`core-config-restart-rev/<coreId>`).
 */
export async function restartPending (db: KvStore, coreIds: string[]): Promise<{ workers: string[]; host: string[] }> {
  const platformRevs = await restartRevs(db);
  const out = { workers: [] as string[], host: [] as string[] };
  for (const coreId of coreIds) {
    const own = isValidCoreId(coreId) ? parseRestartRevs(await db.getPlatformKv(CORE_RESTART_REV_PREFIX + coreId)) : { rev: 0, hostRev: 0 };
    const rev = Math.max(platformRevs.rev, own.rev);
    const hostRev = Math.max(platformRevs.hostRev, own.hostRev);
    if (rev === 0 && hostRev === 0) continue;
    const row = parseCoreRow(await db.getPlatformKv(CORE_REV_PREFIX + coreId));
    if (rev > 0 && (row?.bootRev ?? 0) < rev) out.workers.push(coreId);
    if (hostRev > 0 && (row?.hostBootRev ?? 0) < hostRev) out.host.push(coreId);
  }
  return out;
}

// ---------------------------------------------------------------- cross-check

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** `over` merged into `base` as the configuration merges its scopes: objects key by key, anything else replaced. */
function mergeAsScopes (base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const out: Record<string, unknown> = structuredClone(base);
  for (const [k, v] of Object.entries(over)) out[k] = mergeAsScopes(base[k], v);
  return out;
}

/**
 * A reader of this core's own values: `getLocal` when the reader has it (a
 * boiler configuration: the files, without the rows of the store), else
 * `get` (the readers a load builds read this core's own values already).
 */
function ownReader (config: { get: (key: string) => unknown; getLocal?: (key: string) => unknown }): (path: string) => unknown {
  return typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
}

/**
 * A reader of `config` with `value` written at `key`: a read of the key, of a
 * path inside it, or of an object holding it sees the value (the rest of the
 * object as `config` has it). An object value of a key without `replaces`
 * merges with this core's own value of the key (`ownReader`: at a write, the
 * files, not the row in force; at a load, what the rows applied before give),
 * as a row merges with the files' value (`hostedSites`: the row's sites and
 * the files' sites).
 */
export function withCandidate (config: { get: (key: string) => unknown; getLocal?: (key: string) => unknown }, key: string, value: unknown): { get: (path: string) => unknown } {
  const target = key.split('.');
  const merges = isPlainObject(value) && (keyDef(key) ?? coreKeyDef(key))?.replaces !== true;
  let effective: { value: unknown } | null = null;
  const candidate = (): unknown => {
    if (effective == null) effective = { value: merges ? mergeAsScopes(ownReader(config)(configPath(key)), value) : value };
    return effective.value;
  };
  return {
    get (path: string): unknown {
      const segs = path.split(':');
      const n = Math.min(segs.length, target.length);
      for (let i = 0; i < n; i++) if (segs[i] !== target[i]) return config.get(path);
      if (segs.length >= target.length) {
        let node: unknown = candidate();
        for (const seg of segs.slice(target.length)) {
          if (node == null || typeof node !== 'object') return undefined;
          node = (node as Record<string, unknown>)[seg];
        }
        return node;
      }
      // An object holding the key: a copy with the value set inside.
      const base = config.get(path);
      const copy: Record<string, unknown> = base != null && typeof base === 'object' && !Array.isArray(base) ? structuredClone(base as Record<string, unknown>) : {};
      setPath(copy, target.slice(segs.length).join('.'), candidate());
      return copy;
    }
  };
}

/**
 * The problems the key's `crossCheck` finds with `value` applied that it does
 * not find without it. The check is given the value and a reader of this
 * core's own values (`ownReader`).
 */
export async function crossCheckProblems (config: { get: (key: string) => unknown; getLocal?: (key: string) => unknown }, key: string, value: unknown, family: Family = 'platform'): Promise<string[]> {
  const check = defOf(family, key)?.crossCheck;
  if (check == null) return [];
  const before = new Set(await check(config));
  return (await check(withCandidate(config, key, value), { value, own: ownReader(config) })).filter((p) => !before.has(p));
}

/**
 * Deletes the row of a key (the key reads the configuration files again) and
 * bumps the revision when there was one. A key outside the schema can be
 * deleted while a row of it is left in the store; otherwise UnknownKeyError.
 * `ifRev` as for `setEntry`.
 */
export async function unsetEntry (db: KvStore, key: string, by: UpdatedBy, opts: WriteOptions = {}): Promise<{ before: Entry | null; rev: number; revBumped: boolean }> {
  const checkedBy = checkUpdatedBy(by);
  if (!isValidKeyName(key)) throw new UnknownKeyError(key);
  const rowKey = ROW_PREFIX + key;
  if (keyDef(key) == null && await db.getPlatformKv(rowKey) == null) throw new UnknownKeyError(key);
  const done = await updateRow(db, rowKey, (current) => {
    if (opts.allowShortening !== true) assertLengthens(key, current, undefined);
    return null;
  }, opts.ifRev);
  if (done.before == null) return { before: null, rev: await currentRev(db), revBumped: false };
  const before = parseRow(key, done.before);
  const bumped = await bumpRevAfterWrite(db, `deletion of row "${key}"`);
  await afterChange(db, bumped, checkedBy, [{ key, before, after: null }], opts);
  return { before, ...bumped };
}

/** Why a seed without a sealer (the API's) skips a secret key: a credential is not copied out of a core's files through the API. */
export const SECRET_SEED_SKIP = 'secret: set it again, or seed it from this core\'s shell (bin/platform-config.js seed --with-secrets)';

/** The scopes of the values a release ships (boiler's hard-coded ones, `default-config.yml`, config/plugins/public-url.js). */
const SHIPPED_SCOPES: ReadonlySet<string> = new Set(['defaults', 'default-file', 'service-defaults']);

/**
 * The value `seed` would copy for `key` from this core (where no row exists),
 * or why it skips the key: no local value (the empty text included; for a
 * secret key any empty value, `isEmptySecretValue`, as `localSecretValue`
 * reads it), the default the release ships, or a value the schema refuses.
 */
export function seedCandidate (config: Pick<ScopedConfig, 'getLocal' | 'getScopeAndValue'>, key: string, family: Family = 'platform'): { value: unknown } | { skip: string } {
  const value = config.getLocal(configPath(key));
  if (value == null || value === '') return { skip: 'no local value' };
  const from = config.getScopeAndValue?.(configPath(key), STORE_SCOPES)?.scope;
  if (from != null && SHIPPED_SCOPES.has(from)) return { skip: 'default value: nothing to take over' };
  if (secretOf(defOf(family, key)) != null && isEmptySecretValue(value)) return { skip: 'no local value' };
  if (valueErrors(key, value, family) != null) return { skip: 'the local value does not match the schema' };
  return { value };
}

/**
 * Copies this core's current values of `keys` (default: every schema key)
 * into the store, only where no row exists (insert-if-absent). A key without
 * a local value (the empty text included: not set), whose local value is the
 * default the release ships (nothing to take over: as a row it would replace
 * what another core's files set), or whose local value the schema refuses, is
 * skipped. The cross-checks are not run (this core runs the value). A store
 * that fails once a row was written stops the seed: the keys left are skipped
 * and what was written is recorded. A key outside the schema throws
 * UnknownKeyError before anything is written.
 */
export async function seed (config: ScopedConfig, db: KvStore, by: UpdatedBy, keys?: string[], opts: WriteOptions = {}): Promise<{ written: string[]; entries: Entry[]; skipped: Array<{ key: string; reason: string }>; rev: number }> {
  const checkedBy = checkUpdatedBy(by);
  const names = keys ?? Object.keys(activeSchema).sort();
  const written: string[] = [];
  const entries: Entry[] = [];
  const skipped: Array<{ key: string; reason: string }> = [];
  let failure: string | null = null;
  for (const key of names) {
    if (!isValidKeyName(key) || keyDef(key) == null) throw new UnknownKeyError(key);
  }
  for (const key of names) {
    if (failure != null) { skipped.push({ key, reason: failure }); continue; }
    const candidate = seedCandidate(config, key);
    if ('skip' in candidate) { skipped.push({ key, reason: candidate.skip }); continue; }
    if (secretOf(keyDef(key)) != null && opts.seal == null) { skipped.push({ key, reason: SECRET_SEED_SKIP }); continue; }
    const updatedAt = Date.now();
    const value = storedValue('platform', key, candidate.value, updatedAt, opts);
    const entry: Entry = { key, value, updatedAt, updatedBy: checkedBy };
    try {
      if (await db.setPlatformKvIfAbsent(ROW_PREFIX + key, serialize(entry))) {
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
  const bumped = await bumpRevAfterWrite(db, 'seed of ' + written.join(', '));
  await afterChange(db, bumped, checkedBy, entries.map((after) => ({ key: after.key, before: null, after })), opts);
  return { written, entries, skipped, rev: bumped.rev };
}

// ---------------------------------------------------------------- scope

/** Why a row is not loaded, or null. */
function rowProblem (entry: Entry, family: Family = 'platform'): string | null {
  if (!isValidKeyName(entry.key)) return 'not a key of this release';
  if (defOf(family, entry.key) == null) {
    if (family === 'platform' && isCoreKey(entry.key)) return 'a per-core key: a row of each core, never of the platform';
    if (family === 'core' && keyDef(entry.key) != null) return 'not a per-core key of this release (a platform row holds it)';
    return 'not a key of this release';
  }
  // A secret: the sealed shape only (its value is checked once opened, `applyRows`).
  if (secretOf(defOf(family, entry.key)) != null) return isSealed(entry.value) ? null : 'a secret key whose row does not hold a sealed value: never applied';
  const errors = valueErrors(entry.key, entry.value, family);
  return errors == null ? null : 'value refused by the schema';
}

/** Whether a row holding `value` is loaded (a key of the family, a value its schema accepts; for a secret key, a sealed value). */
export function rowLoadable (key: string, value: unknown, family: Family = 'platform'): boolean {
  return rowProblem({ key, value, updatedAt: 0, updatedBy: { ...UNKNOWN_WRITER } }, family) == null;
}

function setPath (tree: Record<string, unknown>, key: string, value: unknown): void {
  const segments = key.split('.');
  let node = tree;
  for (const seg of segments.slice(0, -1)) {
    const child = node[seg];
    if (child == null || typeof child !== 'object' || Array.isArray(child)) node[seg] = {};
    node = node[seg] as Record<string, unknown>;
  }
  node[segments[segments.length - 1]] = value;
}

/** Skipped rows already reported by this process (`<key>|<reason>`): once each. */
const reportedRows = new Set<string>();

export type NotApplied =
  | { reason: 'ignored' | 'pinned' | 'not-applicable'; detail: string }
  /** A sign-in policy row laxer than the value this core's operator set (`local`), which the core keeps. */
  | { reason: 'floor'; detail: string; local: unknown }
  /**
   * A secret row this core does not apply: it cannot open it (`secret-key`:
   * no key, or sealed under another), it does not open (`secret-damaged`), it
   * was sealed for another destination than this core's (`secret-destination`),
   * or this core takes no secret from the store (`secrets-off`).
   */
  | { reason: 'secret-key' | 'secret-damaged' | 'secret-destination' | 'secrets-off'; detail: string };

/** The reasons of a secret row not applied. */
export const SECRET_NOT_APPLIED: ReadonlySet<string> = new Set(['secret-key', 'secret-damaged', 'secret-destination', 'secrets-off']);

/** What `rowNotApplied` and the readers built on it read of this core's configuration. */
export type LocalConfig = Pick<ScopedConfig, 'get' | 'getLocal' | 'getScopeAndValue'>;

/**
 * The value this core's operator set for `path` (a configuration path, `a:b`):
 * any layer but the platform store and the defaults the release ships
 * (`SHIPPED_SCOPES`), or undefined when only those define it. A deny-list on
 * purpose: a layer an allow-list missed would silently lose a core its floor,
 * while a value wrongly taken for a floor shows as a row "not applied" with
 * its reason. The `test` and `memory` scopes count as the operator's. Without
 * `getScopeAndValue` (partial readers): the local value, the strict side.
 */
export function operatorLocal (config: Pick<ScopedConfig, 'getLocal' | 'getScopeAndValue'>, path: string): unknown {
  if (typeof config.getScopeAndValue !== 'function') return config.getLocal(path);
  const found = config.getScopeAndValue(path, STORE_SCOPES);
  if (found == null || SHIPPED_SCOPES.has(found.scope)) return undefined;
  return config.getLocal(path);
}

/**
 * The value of this core's files (or environment, command line) for the
 * secret key `key`, as the views show it by fingerprint and `seed
 * --with-secrets` would seal it: `operatorLocal`, undefined when only the
 * shipped defaults define it or when it is empty (`isEmptySecretValue`: the
 * `[]` / `{}` of a default the files repeat holds no credential). What this
 * core applies is unchanged: only what is reported as "the files' value".
 */
export function localSecretValue (config: Pick<ScopedConfig, 'getLocal' | 'getScopeAndValue'>, key: string): unknown {
  const value = operatorLocal(config, configPath(key));
  return isEmptySecretValue(value) ? undefined : value;
}

/**
 * Why a row of a key with a floor order is not applied on this core, or
 * null: the operator's own value is stricter than the row. The operator's
 * value is compared as the readers read it (`operatorValue`: a number
 * written as text is that number, a lifetime of 0 the engine's default); one
 * that still has no rank fails closed: no row is applied here (reason
 * `floor`, "file value not comparable"), the core keeps its own value. A row
 * holding the strict value of a switch (the only one a row may hold) applies
 * whatever the operator wrote.
 */
function floorNotApplied (config: Pick<ScopedConfig, 'getLocal' | 'getScopeAndValue'>, key: string, value: unknown, def: KeyDef | null): NotApplied | null {
  const order = def?.floor;
  if (order == null) return null;
  const rowRank = floorRank(order, value);
  if (rowRank == null) return null;
  if (typeof order.stricter === 'boolean' && rowRank === 1) return null;
  const local = operatorLocal(config, configPath(key));
  if (local === undefined) return null;
  const read = operatorValue(order, local, def?.floorRead);
  const localRank = floorRank(order, read);
  const keeps = 'this core keeps its value (a row applies here only when it is at least as strict; to loosen it here, change or remove the line in this core\'s files)';
  if (localRank == null) {
    return {
      reason: 'floor',
      local,
      detail: `${key} is ${JSON.stringify(local)} in the files of this core: file value not comparable with ${JSON.stringify(value)} ` +
        `(not a value of the key's order), so no row applies here; ${keeps}`
    };
  }
  if (rowRank >= localRank) return null;
  const readAs = isDeepStrictEqual(read, local) ? '' : ` (read as ${JSON.stringify(read)})`;
  return {
    reason: 'floor',
    local,
    detail: `${key} is ${JSON.stringify(local)}${readAs} in the files of this core, stricter than ${JSON.stringify(value)}: ${keeps}`
  };
}

/**
 * Why a row the schema accepts is not loaded on this core, or null: the core
 * ignores the store, pins the key to its files, its operator set a stricter
 * value of a sign-in policy key (`floor`), or the key's `localCheck` refuses
 * the value here. The key's `crossCheck`, which also depends on the other
 * rows, is the second step (`applyRows`, `notAppliedRows`).
 */
export function rowNotApplied (config: LocalConfig, entry: Pick<Entry, 'key' | 'value'>,
  settings: ConfigStoreSettings = configStoreSettings(config), family: Family = 'platform'): NotApplied | null {
  if (settings.ignore) return { reason: 'ignored', detail: 'this core loads no value from the platform store (platform.configStore.ignore)' };
  if (isPinnedLocal(settings, entry.key)) return { reason: 'pinned', detail: 'this core takes the key from its own files (platform.configStore.localOnly)' };
  const def = defOf(family, entry.key);
  // A secret has no floor order nor local check (their messages quote values;
  // a unit test holds it): here the value may be a sealed object or a clear one.
  // An early secret runs the early check only, which takes no value.
  if (secretOf(def) != null) {
    if (def?.early !== true) return null;
    const why = earlyLocalCheck(config);
    return why == null ? null : { reason: 'not-applicable', detail: why };
  }
  const floor = floorNotApplied(config, entry.key, entry.value, def);
  if (floor != null) return floor;
  const check = def?.localCheck;
  let why: string | null = null;
  try {
    why = check == null ? null : check(config, entry.value);
  } catch (err) {
    why = 'the check of this core failed (' + (err as Error).message + ')';
  }
  return why == null ? null : { reason: 'not-applicable', detail: why };
}

const NOT_APPLIED_TAG: Record<NotApplied['reason'], string> = {
  ignored: 'platform-config-ignored',
  pinned: 'platform-config-pinned',
  'not-applicable': 'platform-config-not-applicable',
  floor: 'platform-config-floor',
  'secret-key': 'platform-config-secret-key',
  'secret-damaged': 'platform-config-secret-damaged',
  'secret-destination': 'platform-config-secret-destination',
  'secrets-off': 'platform-config-secrets-off'
};

/**
 * A secret row (`KeyDef.secret`) opened for this core: the row with its
 * opened value (`stored`: the sealed object) and the destination sealed with
 * it, or why it does not apply here. A row of another key is given back as is.
 * The opened value is checked against the key's schema again.
 */
function openRow (config: LocalConfig, entry: Entry, family: Family, coreId: string, settings: ConfigStoreSettings): { entry: Entry; dest?: unknown } | { notApplied: NotApplied } {
  const def = defOf(family, entry.key);
  if (secretOf(def) == null) return { entry };
  if (!settings.secrets) {
    return { notApplied: { reason: 'secrets-off', detail: 'this core takes no secret from the platform store (platform.configStore.secrets: false): the local value stays' } };
  }
  // Under the root in effect, or the previous one while a change of root is in progress (`openingKeys`).
  const opened = openWithAny(family, coreId, entry.key, entry.value, entry.updatedAt, openingKeys(family, config));
  if ('refused' in opened) return { notApplied: { reason: opened.refused, detail: opened.detail } };
  if (valueErrors(entry.key, opened.value, family) != null) {
    return { notApplied: { reason: 'secret-damaged', detail: 'the opened value is refused by the key\'s schema in this release: the local value stays' } };
  }
  return { entry: { ...entry, value: opened.value, stored: entry.value }, dest: opened.hasDest ? opened.dest : undefined };
}

/** Why a secret bound to a destination does not apply with what `reader` gives, or null. */
function destinationProblem (reader: ConfigReader, key: string, family: Family, dest: unknown): NotApplied | null {
  const bound = secretOf(defOf(family, key))?.boundTo ?? [];
  if (bound.length === 0) return null;
  if (sameDestination(destinationOf(bound, (p) => reader.get(p)), dest)) return null;
  return {
    reason: 'secret-destination',
    detail: `sealed for another destination than this core's (${bound.join(', ')}): the stored credential is not sent there, the local value stays`
  };
}

type ConfigReader = { get: (key: string) => unknown };

/** The problems a row adds to what `reader` gives (its key's `crossCheck`), or null. */
async function rowCrossProblem (reader: ConfigReader, entry: Entry, family: Family): Promise<string | null> {
  try {
    const problems = await crossCheckProblems(reader, entry.key, entry.value, family);
    return problems.length > 0 ? problems.join('; ') : null;
  } catch (err) {
    return 'the check of this core failed (' + (err as Error).message + ')';
  }
}

/**
 * Which of `entries` (loadable rows) this core applies, the others with why
 * (`rowNotApplied`, then the key's `crossCheck`), and a reader of the
 * configuration that gives. The cross-checks run on this core's own values
 * with the rows applied before, in key order, and again on the rows refused
 * as long as one more applies (a value that needs another row's value). So
 * the configuration a core loads has no problem its files do not have.
 * `base`: what the rows are applied over (this core's own values, or for the
 * rows of this core, its own values with the platform rows applied).
 */
async function applyRows (config: LocalConfig, entries: Entry[], family: Family = 'platform', base?: ConfigReader,
  coreId: string = ownCoreId(config)): Promise<{ applied: Entry[]; notApplied: Map<string, NotApplied>; reader: ConfigReader; dests: Map<string, unknown> }> {
  const settings = configStoreSettings(config);
  const applied: Entry[] = [];
  const notApplied = new Map<string, NotApplied>();
  let reader: ConfigReader = base ?? { get: (path) => config.getLocal(path) };
  const plain: Entry[] = [];
  // The secrets bound to a destination, judged once every other row is (their
  // destination is what this core reads in the end), with the destination
  // sealed beside each (by key).
  const bound: Entry[] = [];
  const dests = new Map<string, unknown>();
  for (const entry of entries) {
    const why = rowNotApplied(config, entry, settings, family);
    if (why != null) { notApplied.set(entry.key, why); continue; }
    const opened = openRow(config, entry, family, coreId, settings);
    if ('notApplied' in opened) { notApplied.set(entry.key, opened.notApplied); continue; }
    if (opened.entry.stored !== undefined && (secretOf(defOf(family, entry.key))?.boundTo.length ?? 0) > 0) {
      dests.set(entry.key, opened.dest);
      bound.push(opened.entry);
    } else {
      plain.push(opened.entry);
    }
  }
  for (const group of [plain, bound]) {
    let left = group;
    for (let progress = true; progress && left.length > 0;) {
      const refused: Entry[] = [];
      for (const entry of left) {
        // A secret bound to a destination: this core's destination (its files with the rows applied) must be the one sealed with it.
        const elsewhere = dests.has(entry.key) ? destinationProblem(reader, entry.key, family, dests.get(entry.key)) : null;
        if (elsewhere != null) {
          refused.push(entry);
          notApplied.set(entry.key, elsewhere);
          continue;
        }
        const why = await rowCrossProblem(reader, entry, family);
        if (why != null) {
          refused.push(entry);
          notApplied.set(entry.key, { reason: 'not-applicable', detail: why });
          continue;
        }
        notApplied.delete(entry.key);
        applied.push(entry);
        reader = withCandidate(reader, entry.key, entry.value);
      }
      progress = refused.length < left.length;
      left = refused;
    }
  }
  return { applied: applied.sort(byKey), notApplied, reader, dests };
}

/** This core's id as the configuration says it (as `boot.ts` `coreIdOf`). */
function ownCoreId (config: Pick<ScopedConfig, 'get'>): string {
  return (config.get('core:id') as string) || 'single';
}

type Judged = { applied: Entry[]; notApplied: Map<string, NotApplied>; reader: ConfigReader };

/**
 * Both families judged in order: the platform rows on this core's own
 * values, then this core's rows on its own values with the platform rows
 * applied (each family on its own: a row of this core this core does not
 * apply leaves the platform row, if any, then the files). A platform secret
 * bound to a destination is judged again on the destination this core reads
 * in the end (its own rows over the platform's): a row of this core that
 * moved it leaves the platform credential unapplied here (`secret-destination`).
 */
async function judgeRows (config: LocalConfig, platformEntries: Entry[], coreEntries: Entry[], coreId: string = ownCoreId(config)): Promise<{ platform: Judged; core: Judged }> {
  const platform = await applyRows(config, platformEntries, 'platform', undefined, coreId);
  const core = await applyRows(config, coreEntries, 'core', platform.reader, coreId);
  if (platform.dests.size > 0 && core.applied.length > 0) {
    platform.applied = platform.applied.filter((entry) => {
      if (!platform.dests.has(entry.key)) return true;
      const elsewhere = destinationProblem(core.reader, entry.key, 'platform', platform.dests.get(entry.key));
      if (elsewhere == null) return true;
      platform.notApplied.set(entry.key, elsewhere);
      return false;
    });
  }
  return { platform, core };
}

/**
 * The loadable rows this core does not apply, with why (judged with this
 * core's rows, which may move the destination of a bound platform secret).
 */
export async function notAppliedRows (config: LocalConfig, db: KvStore): Promise<Map<string, NotApplied>> {
  const coreId = ownCoreId(config);
  return (await judgeRows(config, await loadableEntries(db, false), await loadableCoreEntries(db, coreId, false), coreId)).platform.notApplied;
}

/** The loadable rows of this core (`coreId`) it does not apply, with why. */
export async function notAppliedCoreRows (config: LocalConfig, db: KvStore, coreId: string = ownCoreId(config)): Promise<Map<string, NotApplied>> {
  return (await judgeRows(config, await loadableEntries(db, false), await loadableCoreEntries(db, coreId, false), coreId)).core.notApplied;
}

/**
 * The rows this core applies now (as a load would), with their opened values
 * for the secrets this core opens (`stored`: the sealed object): for the
 * command line and the reports of this core, never answered as they are.
 */
export async function appliedNow (config: LocalConfig, db: KvStore, coreId: string = ownCoreId(config)): Promise<{ platform: Entry[]; core: Entry[] }> {
  return await appliedEntries(config, db, coreId, false);
}

/** A row of the given value, for a reader of what a change would give. */
function candidates (entries: Entry[], changes: ReadonlyMap<string, unknown>): Entry[] {
  const out = entries.filter((e) => !changes.has(e.key));
  for (const [key, value] of changes) {
    // A sealed value (an import writes it as it is) is a row of its own time: it opens as that row.
    if (value !== undefined) out.push({ key, value, updatedAt: isSealed(value) ? value.at : 0, updatedBy: { ...UNKNOWN_WRITER } });
  }
  return out.sort(byKey);
}

/**
 * What this core would read with `changes` made to the platform rows (a
 * value of the schema, or undefined: the row removed) and `coreChanges` to
 * its own rows; without changes, what a process that did not load the scope
 * should read (the command-line tools).
 */
export async function readerWith (config: LocalConfig, db: KvStore, changes: ReadonlyMap<string, unknown> = new Map(),
  coreChanges: ReadonlyMap<string, unknown> = new Map()): Promise<ConfigReader> {
  const coreId = ownCoreId(config);
  const coreEntries = isValidCoreId(coreId) ? await loadableCoreEntries(db, coreId, false) : [];
  return (await judgeRows(config, candidates(await loadableEntries(db, false), changes), candidates(coreEntries, coreChanges), coreId)).core.reader;
}

/** Warns once of each row not applied on this core (by key, reason and value). */
function warnNotApplied (entries: Entry[], notApplied: ReadonlyMap<string, NotApplied>, label: (key: string) => string): void {
  for (const entry of entries) {
    const why = notApplied.get(entry.key);
    if (why == null) continue;
    const seen = label(entry.key) + '|' + why.reason + '|' + createHash('sha256').update(JSON.stringify(entry.value)).digest('hex');
    if (reportedRows.has(seen)) continue;
    reportedRows.add(seen);
    logger.warn(`[${NOT_APPLIED_TAG[why.reason]}] row "${label(entry.key)}" not applied on this core (${why.detail}): the local value stays`);
  }
}

/**
 * The loadable rows this core applies, of the platform and of this core
 * (ignored, pinned and not-applicable rows left out, warned once each).
 */
async function appliedEntries (config: LocalConfig, db: KvStore, coreId: string, warn: boolean): Promise<{ platform: Entry[]; core: Entry[] }> {
  if (configStoreSettings(config).ignore) return { platform: [], core: [] };
  const platformEntries = await loadableEntries(db, warn);
  const coreEntries = await loadableCoreEntries(db, coreId, warn);
  const judged = await judgeRows(config, platformEntries, coreEntries, coreId);
  if (warn) {
    warnNotApplied(platformEntries, judged.platform.notApplied, (key) => key);
    warnNotApplied(coreEntries, judged.core.notApplied, (key) => coreRowPrefix(coreId) + key);
  }
  return { platform: judged.platform.applied, core: judged.core.applied };
}

/** The rows of the schema keys whose value the schema accepts. */
async function loadableEntries (db: KvStore, warn: boolean): Promise<Entry[]> {
  return keepLoadable(await listEntries(db), 'platform', (key) => key, warn);
}

/** The rows of `coreId` of the keys a row of a core may hold, whose value the schema accepts. */
async function loadableCoreEntries (db: KvStore, coreId: string, warn: boolean): Promise<Entry[]> {
  if (!isValidCoreId(coreId)) return [];
  return keepLoadable(await listCoreEntries(db, coreId), 'core', (key) => coreRowPrefix(coreId) + key, warn);
}

function keepLoadable (entries: Entry[], family: Family, label: (key: string) => string, warn: boolean): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    const problem = rowProblem(entry, family);
    if (problem != null) {
      const seen = label(entry.key) + '|' + problem;
      if (warn && !reportedRows.has(seen)) {
        reportedRows.add(seen);
        logger.warn(`[platform-config-invalid] row "${label(entry.key)}" skipped (${problem}): the local value stays`);
      }
      continue;
    }
    out.push(entry);
  }
  return out;
}

/** What a load gave this process: the revision, the platform keys and this core's keys it applies. */
export type LoadState = { rev: number; keys: string[]; coreKeys: string[] };

let loaded: LoadState | null = null;
let reloadChain: Promise<unknown> = Promise.resolve();

/** The revision recorded for a core (`core-config-rev/<coreId>`), null when none or malformed. */
async function recordedRev (db: KvStore, coreId: string): Promise<number | null> {
  return parseCoreRow(await db.getPlatformKv(CORE_REV_PREFIX + coreId))?.rev ?? null;
}

/** Records the revision a process of this core loaded (the boot revisions of the row kept). */
async function recordLoadedRev (db: KvStore, coreId: string, rev: number): Promise<void> {
  await casUpdate(db, CORE_REV_PREFIX + coreId, (raw) => {
    const row = parseCoreRow(raw);
    if (row?.rev === rev) return raw;
    return JSON.stringify({ ...(row ?? {}), rev, at: Date.now() });
  });
}

/** What this process loaded last, or null before the first load. */
export function loadedState (): LoadState | null {
  return loaded;
}

/** The rows the last load of this process applied, by family (what the boot cache keeps), or null before the first load. */
let lastApplied: { rev: number; platform: Entry[]; core: Entry[] } | null = null;
export function appliedRows (): { rev: number; platform: Entry[]; core: Entry[] } | null {
  return lastApplied;
}

/** Tests only: this process as before its first load (`state`), or back to a state saved with `loadedState()`. */
export function setLoadedStateForTests (state: LoadState | null): void {
  loaded = state;
  if (state == null) lastApplied = null;
}

type LoadListener = (state: LoadState) => unknown;
const loadListeners = new Set<LoadListener>();

/**
 * Calls `listener` after each load of the scope in this process (boot,
 * periodic check, reload after a change), for a component that built
 * something once from store-backed keys and must follow them (the master's
 * certificate orchestrator). A listener compares the values itself: a load
 * does not mean a change. Its failure is logged. Answers the removal.
 */
export function onScopeLoaded (listener: LoadListener): () => void {
  loadListeners.add(listener);
  return () => { loadListeners.delete(listener); };
}

function notifyLoaded (state: LoadState): void {
  for (const listener of loadListeners) {
    try {
      Promise.resolve(listener(state)).catch((err: Error) => logger.warn('a listener of the platform configuration load failed: ' + err.message));
    } catch (err) {
      logger.warn('a listener of the platform configuration load failed: ' + (err as Error).message);
    }
  }
}

/** The tree of a scope holding `entries`, and its atomic paths (the keys marked `replaces`). */
export function scopeTree (entries: Array<Pick<Entry, 'key' | 'value'>>, family: Family): { tree: Record<string, unknown>; keys: string[]; atomicPaths: string[] } {
  const tree: Record<string, unknown> = {};
  const keys: string[] = [];
  const atomicPaths: string[] = [];
  for (const entry of entries) {
    setPath(tree, entry.key, entry.value);
    keys.push(entry.key);
    // An object row that replaces the lower scopes' value whole (never merged with it).
    if (defOf(family, entry.key)?.replaces === true) atomicPaths.push(configPath(entry.key));
  }
  return { tree, keys, atomicPaths };
}

/**
 * Fills the `platform-store` scope of the configuration with the valid
 * platform rows this core applies, and the `core-store` scope with its own
 * valid rows it applies (an unknown or invalid row is skipped with a
 * warning, and so is a row this core ignores, pins or cannot apply), empties
 * the `store-cache` scope (the store answered: it holds the truth), and
 * records the revision this core runs (`core-config-rev/<coreId>`) when the
 * recorded one differs; nothing is written while the store holds no row and
 * was never written (an upgrade writes nothing). Loads run one at a time in
 * a process.
 */
export async function loadScope (config: ScopedConfig, db: KvStore, coreId: string): Promise<LoadState> {
  const run = reloadChain.then(async () => {
    // The roots the platform records, before a row is opened: the previous root opens rows only while recorded.
    await noteKeyRootRow(db as unknown as Pick<KeyRootKv, 'getPlatformKv'>);
    // The revision first: a change landing during the read bumps it after, so the next poll reloads.
    const rev = await currentRev(db);
    const applied = await appliedEntries(config, db, coreId, true);
    const platform = scopeTree(applied.platform, 'platform');
    const core = scopeTree(applied.core, 'core');
    // No await between the three: no reader sees one scope replaced and not the others.
    config.replaceScopeConfig(CORE_STORE_SCOPE, core.tree, { atomicPaths: core.atomicPaths });
    config.replaceScopeConfig(STORE_CACHE_SCOPE, {});
    config.replaceScopeConfig(PLATFORM_STORE_SCOPE, platform.tree, { atomicPaths: platform.atomicPaths });
    const keys = platform.keys;
    loaded = { rev, keys, coreKeys: core.keys };
    lastApplied = { rev, platform: applied.platform, core: applied.core };
    if (rev !== 0 || keys.length > 0 || core.keys.length > 0) {
      try {
        if (await recordedRev(db, coreId) !== rev) await recordLoadedRev(db, coreId, rev);
      } catch (err) {
        logger.warn(`could not record the configuration revision of core ${coreId}: ${(err as Error).message}`);
      }
    }
    return { rev, keys, coreKeys: core.keys };
  });
  reloadChain = run.catch(() => {});
  const state = await run;
  notifyLoaded(state);
  return state;
}

/** `platform.configPollSeconds`, within 1 to 3600 (default 15). */
export function pollSeconds (config: Pick<ScopedConfig, 'get'>): number {
  const v = config.get('platform:configPollSeconds');
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= MAX_POLL_SECONDS ? v : DEFAULT_POLL_SECONDS;
}

/**
 * Checks the revision every `platform.configPollSeconds` and reloads the
 * scope when it changed, and unconditionally every `fullReloadEvery` checks
 * (default 20), so a row written without its revision bump is still loaded.
 * The timer does not keep the process alive; a failed check keeps the values
 * loaded and is logged once until a check succeeds.
 */
export function startPolling (config: ScopedConfig, db: KvStore, coreId: string,
  onChange?: (state: { rev: number; keys: string[] }) => void, options: { fullReloadEvery?: number } = {}): () => void {
  const fullReloadEvery = options.fullReloadEvery ?? DEFAULT_FULL_RELOAD_EVERY;
  let busy = false;
  let failing = false;
  let checks = 0;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      checks++;
      const rev = await currentRev(db);
      const changed = loaded == null || rev !== loaded.rev;
      if (changed || checks % fullReloadEvery === 0) {
        const state = await loadScope(config, db, coreId);
        if (changed && onChange != null) onChange(state);
      }
      failing = false;
    } catch (err) {
      if (!failing) logger.warn('platform configuration check failed (the values loaded are kept): ' + (err as Error).message);
      failing = true;
    } finally {
      busy = false;
    }
  }, pollSeconds(config) * 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

export type EventTypesSource = { url: string; guarded: boolean };

/**
 * Where a process loads the event types catalogue from, in order: the value
 * of the platform store when there is one (guarded, https, public hosts, no
 * redirect, unless it equals the local value), then this core's local value
 * when it differs, so a wrong row cannot leave every core without its
 * catalogue at the next restart. Without a store value: the value in force,
 * unguarded.
 */
export function eventTypesSources (config: Pick<ScopedConfig, 'get' | 'getLocal'> & {
  getScopeAndValue?: (key: string) => { scope: string; value: unknown } | null;
}): EventTypesSource[] {
  const path = 'service:eventTypes';
  const found = typeof config.getScopeAndValue === 'function' ? config.getScopeAndValue(path) : null;
  const local = typeof config.getLocal === 'function' ? config.getLocal(path) : config.get(path);
  if (found == null || !isStoreScope(found.scope) || typeof found.value !== 'string') {
    const url = found?.value ?? local;
    return typeof url === 'string' ? [{ url, guarded: false }] : [];
  }
  const out: EventTypesSource[] = [{ url: found.value, guarded: found.value !== local }];
  if (typeof local === 'string' && local !== found.value) out.push({ url: local, guarded: false });
  return out;
}

/** Rows that hide a different local value (files, environment) on this core (rows it does not apply hide nothing). */
export async function localOverrides (config: ScopedConfig, db: KvStore): Promise<Array<{ key: string; local: unknown }>> {
  const out: Array<{ key: string; local: unknown }> = [];
  for (const entry of (await appliedEntries(config, db, ownCoreId(config), false)).platform) {
    // A secret: the files' own value only (`localSecretValue`), never a shipped or empty default.
    const local = isSealed(entry.stored) ? localSecretValue(config, entry.key) : config.getLocal(configPath(entry.key));
    if (local === undefined) continue;
    if (isSealed(entry.stored)) {
      // A secret: compared, and shown, by fingerprint only (under the key that sealed the row).
      const material = materialFor(openingKeys('platform', config), entry.stored.kc);
      const fingerprint = material == null ? undefined : fingerprintWith(material, entry.key, local);
      if (fingerprint !== entry.stored.fp) out.push({ key: entry.key, local: fingerprint == null ? { set: true } : { set: true, fingerprint } });
    } else if (!isDeepStrictEqual(local, entry.value)) {
      out.push({ key: entry.key, local });
    }
  }
  return out;
}

/**
 * The cores of `coreIds` whose processes did not load the current revision
 * (`rev` null: never recorded). The record of a core is the last one any of
 * its processes wrote: a core with one lagging process can read as current.
 */
export async function coresBehind (db: KvStore, coreIds: string[]): Promise<Array<{ coreId: string; rev: number | null }>> {
  const current = await currentRev(db);
  const out: Array<{ coreId: string; rev: number | null }> = [];
  for (const coreId of coreIds) {
    const rev = await recordedRev(db, coreId);
    if (rev == null ? current > 0 : rev < current) out.push({ coreId, rev });
  }
  return out;
}
