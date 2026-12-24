/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { getLogger, STORE_CACHE_SCOPE } from '@pryv/boiler';
import { defOf, valueErrors, rowNotApplied, configStoreSettings, isValidKeyName, appliedRows, configPath, loadedState } from './index.ts';
import type { ScopedConfig, Entry, Family, LocalConfig } from './index.ts';
import { DATA_STORE_NOT_STARTED, secretOf } from './schema.ts';
import { isSealed, openWithAny, openingKeys, secretView, destinationOf, sameDestination } from './secrets.ts';
import { cacheFilePath, CACHE_FILE_NAME } from './cachePath.ts';
import { readKeyRoot, readKeyRootPreviousForPlatformRows, deriveFromRoot } from '../keys/keyRoot.ts';
import { keyPostureOf } from '../keys/keyPosture.ts';
import { ProjectVersion } from 'middleware/src/project_version.ts';

export { cacheFilePath, CACHE_FILE_NAME };

/**
 * The boot cache of the platform configuration: a copy, on this core's disk,
 * of the platform store's rows this core applied at its last load, which
 * every process of the core reads when it starts, before the store answers.
 *
 * - It gives the keys read before the store answers (`KeyDef.early`: the
 *   integrity switches, the log levels) the value of
 *   their row, and keeps a core that restarts while the store does not
 *   answer on its last applied configuration instead of its files alone.
 *   There is no maximum age: a core stopped for months and started while the
 *   store does not answer runs on its last file (the outage case), with one
 *   warning giving the revision and the age.
 * - It is held in the `store-cache` scope (below the rows, above the files),
 *   emptied as soon as the store answered (`loadScope`): the rows hold the
 *   truth from then on, a row removed meanwhile does not survive in memory.
 * - Written by the master only (`master.ts`): after its boot load (before it
 *   forks a worker), before a restart of the workers, and after each later
 *   load; started while the store does not answer, it writes the file again
 *   without what its boot checks dropped, so the processes that run no boot
 *   checks (HFS, previews) read what the master kept. Never a key marked
 *   `sensitive`, but a secret (`KeyDef.secret`) as its sealed object, exactly
 *   as the store holds it (never its opened value): each process opens it
 *   with this core's key when it reads the file (`judgeCache`), so a core
 *   that restarts while the store does not answer keeps its credentials; a
 *   file of another core (another `core.secretsKey`) opens none of its own
 *   secrets. Mode 600, written to a temporary file then renamed. The
 *   command line (`unset` on a core's shell) also rewrites it, without a
 *   lock: see `removeCachedKey`.
 * - Read by the master and the API, HFS and previews workers at their start
 *   (a boiler `lateSync` step), never under `skipOverrideConfig` (tests).
 *   Each entry is judged again as a row is at load, with what is
 *   synchronous: a key of this release and of its family, its schema and
 *   value check, then this core's `platform.configStore` (ignore, pins), the
 *   floor against the files as they are now, the key's local check. So the
 *   cache never holds a value a row could not, and a file line tightened
 *   since wins. What the boot checks still refuse is dropped by them
 *   (config-validation.js): a cached value never stops a boot. An entry
 *   whose check needs the storages (the account quotas) waits until they
 *   started (`applyWaitingEntries`); it is not counted as dropped.
 * - `mac`: an HMAC keyed from the key root (`keys/keyRoot.ts`: `auth.keyRoot`,
 *   else `auth.adminAccessKey`) and this core's id (in the HKDF info: a file
 *   signed for another core never verifies, whatever its `coreId` field says),
 *   so a rotation of the admin key keeps the file valid once `auth.keyRoot`
 *   is set. A file an earlier release keyed from the admin key directly is
 *   ignored once (`[platform-config-cache-invalid]`), then written again at
 *   the next load. While `auth.keyRootPrevious` is set and the platform row
 *   records it (a declared change of root; before this process read the row,
 *   as at the master's first read, set is enough), a file signed under that
 *   root is used, and signed again under the
 *   current one at the next load; its sealed entries open under either root
 *   (`openingKeys`). Such a file is never signed again before the row was
 *   read (`rewriteBootCache` removes it), and once the master's key-root check
 *   read a row that no longer records that root, before it forks, its values
 *   are dropped and the file removed (`dropCacheOfFormerRoot`); the workers
 *   inherit what the master read. It detects a truncated or hand-edited file, or
 *   one copied from another core or platform. It is not a security boundary:
 *   whoever can write the data directory can read this core's configuration
 *   files and the store's credentials, and so write the rows themselves. A
 *   file that fails a check is ignored (one warning), and so is one that is
 *   not a regular file of this process's user, not writable by anyone else
 *   (checked on the open descriptor, symbolic links refused, at most
 *   `MAX_FILE_BYTES` read).
 * - `checked`, the mark of a checked start (`CheckedMark`): the master's
 *   writes carry it only once its start was checked against the store
 *   (`noteCheckedStart`, after the key-root check matched and the boot
 *   completed), or, started without the store, the mark it read
 *   (`carryCheckedMark`); a refusal of the key-root check removes it
 *   (`revokeCheckedStart`). A master starts while the store does not answer
 *   only on a file with the mark of this release and of the key settings in
 *   effect (`storeDownStartRefusal`, `storeDownStart.ts`). So the `mac` now
 *   also conditions such a start: the file's protection is the data
 *   directory's permissions together with the key root.
 * - `platform.configStore.ignore: true`: nothing read, nothing written, the
 *   file removed by the master at its start. `platform.configStore.cacheFile:
 *   false`: no cache at all (the early keys' rows are then not applied on
 *   this core, schema.ts `earlyLocalCheck`).
 */

export const CACHE_VERSION = 1;
/** A file larger than this is not read. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** The purpose label of the `mac` key, derived from the key root (followed by `:` and this core's id). */
export const BOOT_CACHE_KEY_PURPOSE = 'platform-config-cache-v1';
/** The HKDF info of the `mac` key of earlier releases, over `auth.adminAccessKey` (recognized to say why such a file is ignored, never trusted). */
const LEGACY_MAC_INFO = 'pryv-platform-config-cache:';
const NO_KEY_ROOT = 'no key root (auth.keyRoot, else auth.adminAccessKey)';

const logger = getLogger('platform-config-cache');

/** What this module reads and writes of the configuration (a boiler `Config`). */
export type CacheConfig = LocalConfig & Pick<ScopedConfig, 'replaceScopeConfig'>;

/**
 * The mark of a checked start (`checked`): written by the master after a
 * start whose key-root check matched the platform store and whose boot
 * completed, with the key settings then in effect (`keys/keyPosture.ts`), the
 * release and the time. A start while the store does not answer needs it
 * (`storeDownStartRefusal`).
 */
export type CheckedMark = { posture: string; release: string; at: number };

/** The file's content: the values by family, keys sorted. */
export type BootCacheContent = {
  v: number;
  coreId: string;
  release: string;
  rev: number;
  writtenAt: number;
  platform: Record<string, unknown>;
  core: Record<string, unknown>;
  /** The mark of the last checked start (absent: none, or revoked). An earlier release ignores it. */
  checked?: CheckedMark;
  mac: string;
};

/** What this process did with the cache at its start (`bootCacheState`). */
export type BootCacheState = {
  /** The file, null when the cache is off (`cacheFile: false`, or no data directory known). */
  path: string | null;
  /** A file was found. */
  present: boolean;
  /** The revision and time of the file read (null: none read). */
  rev: number | null;
  writtenAt: number | null;
  /** The file passed its checks and its entries went into the `store-cache` scope (maybe none of them). */
  usedAtBoot: boolean;
  /** The keys the scope holds (by family), until the store answers. */
  keys: { platform: string[]; core: string[] };
  /** Entries left out (`<family>:<key>`): refused when read, or dropped by the boot checks. */
  dropped: string[];
  /** Entries waiting for the storages to start before they are judged (`<family>:<key>`): not dropped. */
  waiting: string[];
  /** Why the file was not used, or null. */
  problem: string | null;
};

/** A cached value judged for this process; a secret with its opened `value`, the sealed object (`stored`) and the destination sealed with it. */
type CachedEntry = { family: Family; key: string; value: unknown; stored?: unknown; dest?: unknown };

let state: BootCacheState = emptyState(null);
/** The entries in the `store-cache` scope (what `dropCachedKeys` rebuilds it from). */
let current: CachedEntry[] = [];
/** Entries whose check needs the storages (`DATA_STORE_NOT_STARTED`). */
let waitingEntries: CachedEntry[] = [];
/** What to leave out of the file when the master writes it again (`rewriteBootCache`): keys dropped by the boot checks, ids refused when read. */
let checkDroppedKeys = new Set<string>();
let refusedIds = new Set<string>();
/** The file used at the start was signed under `auth.keyRootPrevious` (see `dropCacheOfFormerRoot`). */
let usedUnderPrevious = false;
/** The mark of the file used at the start (null: none, or not one). */
let markRead: CheckedMark | null = null;
/**
 * The mark the master's writes of the file carry: none until its start was
 * checked (`noteCheckedStart`), or the one read when it started while the
 * store did not answer (`carryCheckedMark`); dropped by `revokeCheckedStart`.
 */
let markInEffect: CheckedMark | null = null;

function emptyState (file: string | null): BootCacheState {
  return { path: file, present: false, rev: null, writtenAt: null, usedAtBoot: false, keys: { platform: [], core: [] }, dropped: [], waiting: [], problem: null };
}

/** What this process did with the cache at its start (a copy). */
export function bootCacheState (): BootCacheState {
  return structuredClone(state);
}

/** Whether the `store-cache` scope holds entries (the store has not answered yet in this process). */
export function cacheInScope (): boolean {
  return loadedState() == null && current.length > 0;
}

function readLocal (config: Pick<LocalConfig, 'get' | 'getLocal'>, p: string): unknown {
  return typeof config.getLocal === 'function' ? config.getLocal(p) : config.get(p);
}

function ownCoreId (config: Pick<LocalConfig, 'get' | 'getLocal'>): string {
  const id = readLocal(config, 'core:id');
  return typeof id === 'string' && id !== '' ? id : 'single';
}

/**
 * The key of the `mac`: HKDF(key root, `BOOT_CACHE_KEY_PURPOSE:<core id>`),
 * from this core's files (the cache is read before the store answers). Null
 * without a usable root (none, a placeholder, or an `auth.keyRoot` that is
 * not a string: never a fallback to the admin key then).
 */
function macKey (config: Pick<LocalConfig, 'get' | 'getLocal'>): Buffer | null {
  let root;
  try {
    root = readKeyRoot({ get: (p: string) => readLocal(config, p) });
  } catch {
    return null;
  }
  if (root == null || root.ikm.includes('REPLACE')) return null;
  return deriveFromRoot(root.ikm, BOOT_CACHE_KEY_PURPOSE + ':' + ownCoreId(config));
}

/**
 * The key of a `mac` the previous root signed (`auth.keyRootPrevious`, while
 * the platform row records it: a change of root in progress), or null: a
 * file written before this core switched to the new root is still used, and
 * signed again at the next load.
 */
function previousMacKey (config: Pick<LocalConfig, 'get' | 'getLocal'>): Buffer | null {
  let previous;
  try {
    previous = readKeyRootPreviousForPlatformRows({ get: (p: string) => readLocal(config, p) });
  } catch {
    return null;
  }
  if (previous == null || previous.ikm.includes('REPLACE')) return null;
  return deriveFromRoot(previous.ikm, BOOT_CACHE_KEY_PURPOSE + ':' + ownCoreId(config));
}

function macMatches (key: Buffer, content: Omit<BootCacheContent, 'mac'>, given: Buffer): boolean {
  const expected = Buffer.from(macOf(key, content), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether `mac` is the one an earlier release computed (keyed from `auth.adminAccessKey` directly). */
function isLegacyMac (config: Pick<LocalConfig, 'get' | 'getLocal'>, content: Omit<BootCacheContent, 'mac'>, given: Buffer): boolean {
  const adminKey = readLocal(config, 'auth:adminAccessKey');
  if (typeof adminKey !== 'string' || adminKey === '') return false;
  const legacy = Buffer.from(macOf(Buffer.from(hkdfSync('sha256', adminKey, Buffer.alloc(0), LEGACY_MAC_INFO + ownCoreId(config), 32)), content), 'hex');
  return given.length === legacy.length && timingSafeEqual(given, legacy);
}

/** JSON with the keys of every object sorted (the form the `mac` covers). */
export function canonical (value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value != null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function macOf (key: Buffer, content: Omit<BootCacheContent, 'mac'>): string {
  return createHmac('sha256', key).update(canonical(content)).digest('hex');
}

let release: string | null = null;
/** The release that writes the file, as the API names it (`.api-version`, as `apiVersion` and the API-Version header). */
function releaseOf (): string {
  if (release == null) {
    try {
      release = new ProjectVersion().version() || 'unknown';
    } catch {
      release = 'unknown';
    }
  }
  return release as string;
}

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** The error code of a failed file call (never its message: it names the path). */
function codeOf (err: unknown): string {
  return String((err as NodeJS.ErrnoException)?.code ?? 'error');
}

const OWNER_PROBLEM = 'not owned by the user this process runs as';

/**
 * The bytes of `file`, read from one descriptor: opened without following a
 * symbolic link (and without blocking on a pipe), then its type, owner, mode
 * and size checked on that descriptor, and at most `MAX_FILE_BYTES` + 1
 * bytes read from it. Null when there is no file.
 */
function readChecked (file: string): { bytes: Buffer } | { problem: string; owner?: number } | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(file, flags);
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') return { problem: 'not a regular file (a symbolic link)' };
    return { problem: 'unreadable (' + code + ')' };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { problem: 'not a regular file' };
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      return { problem: `${OWNER_PROBLEM} (the file's owner is uid ${stat.uid}, this process runs as uid ${process.getuid()})`, owner: stat.uid };
    }
    if ((stat.mode & 0o022) !== 0) return { problem: 'writable by other users (the core writes it with mode 600)' };
    if (stat.size > MAX_FILE_BYTES) return { problem: 'too large' };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_FILE_BYTES) return { problem: 'too large' };
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return { bytes: Buffer.concat(chunks, total) };
  } catch (err) {
    return { problem: 'unreadable (' + codeOf(err) + ')' };
  } finally {
    try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * The content of the cache file, checked (a regular file of this process's
 * user that nobody else may write, not too large, JSON of the expected shape,
 * version, this core's id, `mac`), or why it is not used (`owner`: the uid of
 * a file of another user).
 */
export function readCacheFile (config: Pick<LocalConfig, 'get' | 'getLocal'>, file: string): { content: BootCacheContent; signedUnderPrevious?: true } | { problem: string; owner?: number } | null {
  const read = readChecked(file);
  if (read == null || 'problem' in read) return read;
  let content: unknown;
  try {
    content = JSON.parse(read.bytes.toString('utf8'));
  } catch (err) {
    return { problem: 'not valid JSON (' + (err as Error).message + ')' };
  }
  if (!isPlainObject(content)) return { problem: 'not a cache file' };
  if (content.v !== CACHE_VERSION) return { problem: `version ${JSON.stringify(content.v)}, this release reads version ${CACHE_VERSION}` };
  if (content.coreId !== ownCoreId(config)) return { problem: 'written for another core' };
  if (!Number.isSafeInteger(content.rev) || (content.rev as number) < 0 || typeof content.writtenAt !== 'number' ||
    !isPlainObject(content.platform) || !isPlainObject(content.core) || typeof content.mac !== 'string' || typeof content.release !== 'string') {
    return { problem: 'not a cache file of the expected shape' };
  }
  const key = macKey(config);
  if (key == null) return { problem: NO_KEY_ROOT + ' to check it with' };
  const { mac, ...rest } = content as BootCacheContent;
  const given = /^[0-9a-f]{64}$/.test(mac) ? Buffer.from(mac, 'hex') : Buffer.alloc(0);
  if (!macMatches(key, rest, given)) {
    // Signed under the previous root (this core switched to a new one since): used, and signed again at the next load.
    const previous = previousMacKey(config);
    if (previous != null && macMatches(previous, rest, given)) return { content: content as BootCacheContent, signedUnderPrevious: true };
    if (isLegacyMac(config, rest, given)) {
      return { problem: 'its mac is keyed from auth.adminAccessKey by an earlier release; this release keys it from the key root: ignored this once, written again at the next load of the platform store' };
    }
    return { problem: 'its mac does not match (edited, truncated, written by another core or platform, or the key root changed since: auth.keyRoot, else auth.adminAccessKey; during a change of root, set auth.keyRootPrevious to the former root to keep using it)' };
  }
  return { content: content as BootCacheContent };
}

/**
 * The entries of `content` this core may apply now, judged as a row is at
 * load with what is synchronous (see the module comment), the others, and
 * those whose check needs the storages (`waiting`).
 */
export function judgeCache (config: LocalConfig, content: Pick<BootCacheContent, 'platform' | 'core'>): {
  entries: CachedEntry[];
  refused: Array<{ id: string; why: string }>;
  waiting: CachedEntry[];
} {
  const settings = configStoreSettings(config);
  const entries: CachedEntry[] = [];
  const refused: Array<{ id: string; why: string }> = [];
  const waiting: CachedEntry[] = [];
  const coreId = ownCoreId(config);
  for (const family of ['platform', 'core'] as const) {
    for (const key of Object.keys(content[family]).sort()) {
      const cached = content[family][key];
      const id = family + ':' + key;
      const def = isValidKeyName(key) ? defOf(family, key) : null;
      if (def == null) { refused.push({ id, why: 'not a key of this release' }); continue; }
      const secret = secretOf(def) != null;
      if (def.sensitive && !secret) { refused.push({ id, why: 'a sensitive key is never cached' }); continue; }
      // A secret: the sealed object, opened with this core's key (synchronous).
      let value = cached;
      let opened: { stored: unknown; dest: unknown } | null = null;
      if (secret) {
        if (!settings.secrets) { refused.push({ id, why: 'this core takes no secret from the platform store (platform.configStore.secrets: false)' }); continue; }
        const o = openWithAny(family, coreId, key, cached, null, openingKeys(family, config));
        if ('refused' in o) { refused.push({ id, why: o.detail }); continue; }
        value = o.value;
        opened = { stored: cached, dest: o.hasDest ? o.dest : undefined };
      }
      let why: string | null;
      try {
        why = valueErrors(key, value, family) != null ? 'value refused by the schema' : rowNotApplied(config, { key, value }, settings, family)?.detail ?? null;
      } catch (err) {
        why = 'the check failed (' + (err as Error).message + ')';
      }
      const entry: CachedEntry = opened == null ? { family, key, value } : { family, key, value, stored: opened.stored, dest: opened.dest };
      if (why === DATA_STORE_NOT_STARTED) { waiting.push(entry); continue; }
      if (why != null) { refused.push({ id, why }); continue; }
      entries.push(entry);
    }
  }
  // A secret bound to a destination: the destination the cached values (this core's over the platform's) and the files give must be the sealed one.
  const given = (path: string): unknown => {
    const key = path.split(':').join('.');
    const own = entries.find((e) => e.family === 'core' && e.key === key) ?? entries.find((e) => e.family === 'platform' && e.key === key);
    return own != null ? own.value : readLocal(config, path);
  };
  const kept: CachedEntry[] = [];
  for (const e of entries) {
    const bound = e.stored !== undefined ? secretOf(defOf(e.family, e.key))?.boundTo ?? [] : [];
    if (bound.length > 0 && !sameDestination(destinationOf(bound, given), e.dest)) {
      refused.push({ id: e.family + ':' + e.key, why: `sealed for another destination than this core's (${bound.join(', ')})` });
      continue;
    }
    kept.push(e);
  }
  return { entries: kept, refused, waiting };
}

function setPath (tree: Record<string, unknown>, key: string, value: unknown): void {
  const segments = key.split('.');
  let node = tree;
  for (const seg of segments.slice(0, -1)) {
    if (!isPlainObject(node[seg])) node[seg] = {};
    node = node[seg] as Record<string, unknown>;
  }
  node[segments[segments.length - 1]] = structuredClone(value);
}

/** Puts `entries` in the `store-cache` scope: the platform values, this core's values over them. */
function fillScope (config: CacheConfig, entries: CachedEntry[]): void {
  const coreKeys = new Set(entries.filter((e) => e.family === 'core').map((e) => e.key));
  current = entries.filter((e) => e.family === 'core' || !coreKeys.has(e.key));
  const tree: Record<string, unknown> = {};
  const atomicPaths: string[] = [];
  for (const family of ['platform', 'core'] as const) {
    for (const e of current.filter((x) => x.family === family)) {
      setPath(tree, e.key, e.value);
      if (defOf(family, e.key)?.replaces === true) atomicPaths.push(configPath(e.key));
    }
  }
  config.replaceScopeConfig(STORE_CACHE_SCOPE, tree, { atomicPaths });
  state.keys = {
    platform: current.filter((e) => e.family === 'platform').map((e) => e.key),
    core: current.filter((e) => e.family === 'core').map((e) => e.key)
  };
}

/** Logged once the logger is set up (the cache is read before it, see boiler `lateSync`). */
function later (fn: () => void): void {
  setImmediate(fn);
}

function forgetProcessState (file: string | null): void {
  state = emptyState(file);
  current = [];
  waitingEntries = [];
  checkDroppedKeys = new Set();
  refusedIds = new Set();
  usedUnderPrevious = false;
  markRead = null;
}

/** The mark of `content`, or null (absent, or not of the expected shape). */
function markOf (content: { checked?: unknown }): CheckedMark | null {
  const m = content.checked;
  if (!isPlainObject(m) || typeof m.posture !== 'string' || !/^[0-9a-f]{64}$/.test(m.posture) ||
    typeof m.release !== 'string' || typeof m.at !== 'number' || !Number.isFinite(m.at)) return null;
  return { posture: m.posture, release: m.release, at: m.at };
}

/**
 * Reads the cache file into the `store-cache` scope (the boiler `lateSync`
 * step of the server processes). Never throws: a file that cannot be used is
 * ignored with one warning, the process boots on its files. `opts.path`: the
 * file (tests), instead of `cacheFilePath`.
 */
export function loadBootCache (config: CacheConfig, opts: { path?: string } = {}): BootCacheState {
  const file = opts.path ?? cacheFilePath(config);
  forgetProcessState(file);
  try {
    if (file == null) return bootCacheState();
    if (configStoreSettings(config).ignore) {
      state.problem = 'this core ignores the platform store (platform.configStore.ignore)';
      return bootCacheState();
    }
    const read = readCacheFile(config, file);
    if (read == null) return bootCacheState();
    state.present = true;
    if ('problem' in read) {
      state.problem = read.problem;
      later(() => logger.warn(`[platform-config-cache-invalid] ${file} ignored: ${read.problem}; this process starts on its files until the platform store answers`));
      return bootCacheState();
    }
    const { content } = read;
    state.rev = content.rev;
    state.writtenAt = content.writtenAt;
    usedUnderPrevious = read.signedUnderPrevious === true;
    markRead = markOf(content);
    const judged = judgeCache(config, content);
    state.dropped = judged.refused.map((r) => r.id);
    refusedIds = new Set(state.dropped);
    waitingEntries = judged.waiting;
    state.waiting = judged.waiting.map((e) => e.family + ':' + e.key);
    fillScope(config, judged.entries);
    state.usedAtBoot = true;
    if (judged.refused.length > 0) {
      later(() => logger.warn(`[platform-config-cache-dropped] cached ${judged.refused.map((r) => `${r.id} (${r.why})`).join(', ')}: left out, the files' values stay`));
    }
  } catch (err) {
    state.problem = 'the cache could not be read (' + (err as Error).message + ')';
    current = [];
    waitingEntries = [];
    try { config.replaceScopeConfig(STORE_CACHE_SCOPE, {}); } catch { /* scope left as it was */ }
    later(() => logger.warn(`[platform-config-cache-invalid] ${String(file)} ignored: ${state.problem}`));
  }
  return bootCacheState();
}

/**
 * The entries that waited for the storages (`judgeCache` `waiting`), judged
 * now: once the storages started and while the store has not answered (the
 * store-down branch of the boot, `boot.ts`). Those that pass join the
 * `store-cache` scope; the others are dropped (warned once). Answers the ids
 * applied.
 */
export function applyWaitingEntries (config: CacheConfig): string[] {
  const waiting = waitingEntries;
  waitingEntries = [];
  state.waiting = [];
  if (waiting.length === 0 || loadedState() != null) return [];
  const content = { platform: {} as Record<string, unknown>, core: {} as Record<string, unknown> };
  for (const e of waiting) content[e.family][e.key] = e.stored !== undefined ? e.stored : e.value;
  const judged = judgeCache(config, content);
  const refused = [...judged.refused, ...judged.waiting.map((e) => ({ id: e.family + ':' + e.key, why: DATA_STORE_NOT_STARTED }))];
  if (judged.entries.length > 0) {
    // A key of this core already in the scope wins over a waiting platform entry (fillScope).
    fillScope(config, [...current, ...judged.entries]);
  }
  if (refused.length > 0) {
    for (const r of refused) { state.dropped.push(r.id); refusedIds.add(r.id); }
    logger.warn(`[platform-config-cache-dropped] cached ${refused.map((r) => `${r.id} (${r.why})`).join(', ')}: left out, the files' values stay`);
  }
  return judged.entries.map((e) => e.family + ':' + e.key);
}

/**
 * Leaves out of the `store-cache` scope the cached keys `drop` selects (a boot
 * check refused the configuration they give); answers those keys
 * (`<family>:<key>`), warned once.
 */
export function dropCachedKeys (config: CacheConfig, drop: (key: string) => boolean, why: string): string[] {
  const out = current.filter((e) => drop(e.key));
  if (out.length === 0) return [];
  fillScope(config, current.filter((e) => !drop(e.key)));
  const ids = out.map((e) => e.family + ':' + e.key);
  for (const e of out) checkDroppedKeys.add(e.key);
  state.dropped.push(...ids);
  logger.warn(`[platform-config-cache-dropped] cached ${ids.join(', ')}: left out (${why}), the files' values stay until the platform store answers`);
  return ids;
}

/** Empties the `store-cache` scope (the store answered, or the boot checks refuse what the cache gives). */
export function clearCacheScope (config: CacheConfig, why?: string): string[] {
  const ids = current.map((e) => e.family + ':' + e.key);
  if (why != null) for (const e of [...current, ...waitingEntries]) checkDroppedKeys.add(e.key);
  current = [];
  config.replaceScopeConfig(STORE_CACHE_SCOPE, {});
  state.keys = { platform: [], core: [] };
  if (why != null && ids.length > 0) {
    state.dropped.push(...ids);
    logger.warn(`[platform-config-cache-dropped] every cached value left out (${why}): this process starts on its files until the platform store answers`);
  }
  return ids;
}

/**
 * After this process's first read of the platform row `key-root/check` (the
 * master's key-root check at its start, before it forks a worker): when the
 * file it read at its start (before the store answered, so before it knew
 * the row) was signed under `auth.keyRootPrevious` and the row no longer
 * records that root (a finished change: the file came back with a restore of
 * the data directory, or was copied), its values leave the `store-cache`
 * scope and the file is removed. Answers whether it did. Never throws.
 */
export function dropCacheOfFormerRoot (config: CacheConfig): boolean {
  if (!usedUnderPrevious || previousMacKey(config) != null) return false;
  usedUnderPrevious = false;
  const why = 'signed under auth.keyRootPrevious, a key root the platform no longer records';
  try {
    // A load since then replaced the scope with the rows (and wrote the file again under the current root).
    if (loadedState() == null) clearCacheScope(config, why);
    const file = state.path;
    const read = file != null ? readCacheFile(config, file) : null;
    if (read != null && 'problem' in read && read.owner == null && removeBootCache(config, file)) {
      logger.warn(`[platform-config-cache] ${file} removed: ${why}`);
    }
  } catch (err) {
    logger.warn(`[platform-config-cache] the cache ${why} could not be dropped: ${(err as Error).message}`);
  }
  return true;
}

let writeWarned = false;
let staleWarned = false;

export type WriteResult = 'written' | 'unchanged' | 'disabled' | 'ignored' | 'nothing-to-cache' | 'removed' | 'failed';

/**
 * The values of `entries` as the file holds them: a secret as its sealed
 * object, exactly as the store holds it (never its opened value); no other
 * sensitive key.
 */
function sortedValues (entries: Entry[], family: Family): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of [...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const def = defOf(family, e.key);
    if (secretOf(def) != null) {
      if (isSealed(e.stored)) out[e.key] = e.stored;
      continue;
    }
    if (def?.sensitive === true) continue;
    out[e.key] = e.value;
  }
  return out;
}

/** Syncs a directory (the rename in it): best effort, not every platform can open a directory. */
function fsyncDir (dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* not supported here: the rename is still atomic */ } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

/** Writes `content` (its `mac` computed here) atomically, mode 600: a temporary file of a random name, synced, renamed, the directory synced. */
function writeFile (file: string, key: Buffer, body: Omit<BootCacheContent, 'mac' | 'writtenAt'>): void {
  const unsigned: Omit<BootCacheContent, 'mac'> = { ...body, writtenAt: Date.now() };
  if (unsigned.checked === undefined) delete unsigned.checked;
  const content: BootCacheContent = { ...unsigned, mac: macOf(key, unsigned) };
  // A random name: a temporary file a killed process left behind never blocks the next write (`wx`).
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeSync(fd, JSON.stringify(content, null, 1) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    throw err;
  }
  fsyncDir(path.dirname(file));
}

/**
 * Removes the temporary files a write killed before its rename left beside
 * the cache file (`<file>.*.tmp`); the master, at its start. Answers how
 * many. Never throws.
 */
export function sweepTemporaryFiles (config: Pick<LocalConfig, 'get' | 'getLocal'>): number {
  const file = cacheFilePath(config);
  if (file == null) return 0;
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.';
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      removed++;
    } catch { /* gone, or not ours to remove */ }
  }
  return removed;
}

/**
 * Writes what this process's last load applied (the master, see `master.ts`),
 * with the mark of a checked start when this process holds one
 * (`markInEffect`). Nothing under `ignore`, without a file or a key root; an
 * unchanged content is not rewritten. While the store holds no row and no
 * revision (a store never written, or reset), the file is written with no
 * value at revision 0 (an existing file's values have no row behind them any
 * more: warned once): a core of a platform that holds no configuration row
 * can start while the store does not answer too. A failure is a warning
 * (once per process), never thrown.
 */
export function writeBootCache (config: Pick<LocalConfig, 'get' | 'getLocal'>): WriteResult {
  const file = cacheFilePath(config);
  if (file == null) return 'disabled';
  if (configStoreSettings(config).ignore) return 'ignored';
  const applied = appliedRows();
  if (applied == null) return 'nothing-to-cache';
  try {
    const key = macKey(config);
    if (key == null) throw new Error(NO_KEY_ROOT + ' to sign it with');
    const body = {
      v: CACHE_VERSION,
      coreId: ownCoreId(config),
      release: releaseOf(),
      rev: applied.rev,
      platform: sortedValues(applied.platform, 'platform'),
      core: sortedValues(applied.core, 'core'),
      checked: markInEffect ?? undefined
    };
    const existing = readCacheFile(config, file);
    if (existing != null && 'content' in existing && existing.signedUnderPrevious !== true) {
      const { mac, writtenAt, ...was } = existing.content;
      if (canonical(was) === canonical(body)) return 'unchanged';
    }
    if (applied.rev === 0 && applied.platform.length === 0 && applied.core.length === 0 && existing != null && 'content' in existing &&
      (Object.keys(existing.content.platform).length > 0 || Object.keys(existing.content.core).length > 0) && !staleWarned) {
      logger.warn(`[platform-config-cache] ${file} emptied: the platform store holds no row nor revision (restored or reset), its values have no row behind them`);
      staleWarned = true;
    }
    writeFile(file, key, body);
    writeWarned = false;
    return 'written';
  } catch (err) {
    if (!writeWarned) logger.warn(`[platform-config-cache] ${file} not written: ${(err as Error).message} (a restart while the platform store does not answer starts on the files)`);
    writeWarned = true;
    return 'failed';
  }
}

/**
 * The master started while the store does not answer: writes the file again
 * without what this process left out (the keys its boot checks dropped, the
 * entries refused when read), same revision, before it forks its workers, so
 * every process reads what the master kept (HFS and previews run no boot
 * checks). `not-needed` when nothing was left out or no file was used.
 */
export function rewriteBootCache (config: Pick<LocalConfig, 'get' | 'getLocal'>): WriteResult | 'not-needed' {
  const file = state.path;
  if (file == null || !state.usedAtBoot || (checkDroppedKeys.size === 0 && refusedIds.size === 0)) return 'not-needed';
  try {
    const read = readCacheFile(config, file);
    if (read == null || 'problem' in read) throw new Error(read == null ? 'the file is gone' : read.problem);
    // Never signed again under the current root: this process has not read the platform row yet, and a file of a
    // change that is finished would then be accepted by every process. Removed: the workers start on their files.
    if (read.signedUnderPrevious === true) {
      removeBootCache(config, file);
      logger.warn(`[platform-config-cache] ${file} removed, not written again without the values left out: it is signed under ` +
        'auth.keyRootPrevious (the workers start on their files until the platform store answers)');
      return 'removed';
    }
    const key = macKey(config);
    if (key == null) throw new Error(NO_KEY_ROOT + ' to sign it with');
    const keep = (family: Family, values: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(values).sort()) {
        if (checkDroppedKeys.has(k) || refusedIds.has(family + ':' + k)) continue;
        out[k] = values[k];
      }
      return out;
    };
    const { content } = read;
    writeFile(file, key, {
      v: CACHE_VERSION,
      coreId: content.coreId,
      release: releaseOf(),
      rev: content.rev,
      platform: keep('platform', content.platform),
      core: keep('core', content.core),
      checked: markInEffect ?? undefined
    });
    return 'written';
  } catch (err) {
    logger.warn(`[platform-config-cache] ${file} not written again without the values left out: ${(err as Error).message} (the workers that run no boot checks may use them until the platform store answers)`);
    return 'failed';
  }
}

/**
 * The keys read before the store answers (`keys`) whose value a process
 * starting now would not get from the file as it is (cached value, else the
 * files'), compared with what this process loaded; and the revision a
 * process starting now would run (the file's, 0 when it is not usable whole).
 * The master, when a write of the file failed.
 */
export function fileLagsBehind (config: LocalConfig & Pick<ScopedConfig, 'get'>, keys: readonly string[]): { keys: string[]; rev: number } {
  const file = cacheFilePath(config);
  let given: Map<string, unknown> = new Map();
  let rev = 0;
  if (file != null && !configStoreSettings(config).ignore) {
    const read = readCacheFile(config, file);
    if (read != null && !('problem' in read)) {
      const judged = judgeCache(config, read.content);
      const coreKeys = new Set(judged.entries.filter((e) => e.family === 'core').map((e) => e.key));
      given = new Map(judged.entries.filter((e) => e.family === 'core' || !coreKeys.has(e.key)).map((e) => [e.key, e.value]));
      rev = judged.refused.length === 0 ? read.content.rev : 0;
    }
  }
  const lag = keys.filter((key) => {
    const p = configPath(key);
    const startValue = given.has(key) ? given.get(key) : readLocal(config, p);
    return canonical(startValue) !== canonical(config.get(p));
  });
  return { keys: lag, rev };
}

/** Removes the cache file; answers whether there was one. Throws when it exists and cannot be removed. */
export function removeBootCache (config: Pick<LocalConfig, 'get' | 'getLocal'>, file: string | null = cacheFilePath(config)): boolean {
  if (file == null) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Removes `key` of `family` from the cache file (a command-line `unset` on
 * this core's shell), signed again. `removed`: the file held it; else
 * `problem` says why the file was not touched when one is there (a file of
 * another user, one that fails its checks, no key root), null when there
 * is no file or it did not hold the key.
 *
 * A read-modify-write without a lock against the master's own writes: a
 * write of the master between the read and the rename here is replaced by
 * this older content minus the key, until the master's next load (at most
 * a few `platform.configPollSeconds`); never a value the master did not
 * write, so tolerated.
 */
export function removeCachedKey (config: Pick<LocalConfig, 'get' | 'getLocal'>, family: Family, key: string): { removed: boolean; problem: string | null } {
  const file = cacheFilePath(config);
  if (file == null) return { removed: false, problem: null };
  const read = readCacheFile(config, file);
  if (read == null) return { removed: false, problem: null };
  if ('problem' in read) return { removed: false, problem: read.problem };
  if (!Object.prototype.hasOwnProperty.call(read.content[family], key)) return { removed: false, problem: null };
  const macK = macKey(config);
  if (macK == null) return { removed: false, problem: NO_KEY_ROOT + ' to sign it with' };
  const { mac, writtenAt, ...body } = read.content;
  const values = { ...body[family] };
  delete values[key];
  // The mark of a checked start is kept only when it did not change since the read (a refusal of the master's
  // key-root check removes it meanwhile: never put back).
  const again = readCacheFile(config, file);
  if (again == null || 'problem' in again || canonical(again.content.checked ?? null) !== canonical(body.checked ?? null)) delete body.checked;
  writeFile(file, macK, { ...body, [family]: values });
  return { removed: true, problem: null };
}

/** The cache file as a command line shows it (`bin/platform-config.js cache show`). */
export function describeCacheFile (config: Pick<LocalConfig, 'get' | 'getLocal'>): {
  path: string | null;
  present: boolean;
  problem: string | null;
  /** The uid owning the file when it is another user's (the command runs as another user than the service, maybe). */
  owner?: number;
  rev?: number;
  writtenAt?: number;
  release?: string;
  entries?: Array<{ family: Family; key: string; value?: unknown; known: boolean; secret?: { set: true; fingerprint?: string } }>;
} {
  const file = cacheFilePath(config);
  if (file == null) return { path: null, present: false, problem: 'the cache is off (platform.configStore.cacheFile: false, or no data directory)' };
  const read = readCacheFile(config, file);
  if (read == null) return { path: file, present: false, problem: null };
  if ('problem' in read) return read.owner != null ? { path: file, present: true, problem: read.problem, owner: read.owner } : { path: file, present: true, problem: read.problem };
  const entries: Array<{ family: Family; key: string; value?: unknown; known: boolean; secret?: { set: true; fingerprint?: string } }> = [];
  for (const family of ['platform', 'core'] as const) {
    for (const key of Object.keys(read.content[family]).sort()) {
      const def = isValidKeyName(key) ? defOf(family, key) : null;
      // A secret by its fingerprint; the value of a key this release does not know (or a sensitive one) is not shown.
      if (def != null && secretOf(def) != null) entries.push({ family, key, known: true, secret: secretView(read.content[family][key]) });
      else if (def == null || def.sensitive) entries.push({ family, key, known: false });
      else entries.push({ family, key, value: read.content[family][key], known: true });
    }
  }
  return { path: file, present: true, problem: null, rev: read.content.rev, writtenAt: read.content.writtenAt, release: read.content.release, entries };
}

/** The mark of the file this process read at its start (null: none, or the file was not used). */
export function bootCacheMark (): CheckedMark | null {
  return markRead == null ? null : { ...markRead };
}

function localReader (config: Pick<LocalConfig, 'get' | 'getLocal'>): { get: (p: string) => unknown } {
  return { get: (p: string) => readLocal(config, p) };
}

/**
 * Why this core cannot start while the platform store does not answer, or
 * null when it can (`bin/master.js`, before the readiness wait): the rqlite
 * platform engine, `platform.configStore.startWithoutStore` not false, a boot
 * cache used at this start (every check of `readCacheFile` passed), signed
 * under the configured root (not `auth.keyRootPrevious`: a first start under
 * a new root needs the store), with the mark of a checked start of this
 * release made with the key settings in effect now (`keys/keyPosture.ts`).
 */
export function storeDownStartRefusal (config: Pick<LocalConfig, 'get' | 'getLocal'>): string | null {
  const engine = readLocal(config, 'storages:platform:engine') ?? 'rqlite';
  if (engine !== 'rqlite') return `the platform engine is '${String(engine)}' (only the rqlite platform engine starts without its store)`;
  const settings = configStoreSettings(config);
  if (!settings.startWithoutStore) return 'platform.configStore.startWithoutStore is false';
  if (settings.ignore) return 'this core ignores the platform store (platform.configStore.ignore)';
  if (state.path == null) return 'the boot cache is off (platform.configStore.cacheFile: false, or no data directory)';
  if (!state.present) return `there is no boot cache (${state.path})`;
  if (!state.usedAtBoot || state.problem != null) return `the boot cache is not usable (${state.problem ?? 'not read'})`;
  if (usedUnderPrevious) return 'the boot cache is signed under auth.keyRootPrevious: the first start under a new key root needs the platform store';
  if (markRead == null) {
    return 'no start of this core was checked against the platform store with this boot cache yet (each core needs one start ' +
      'with the store after an upgrade, and after a start the key-root check refused)';
  }
  if (markRead.release !== releaseOf()) {
    return `the last checked start was made by release ${markRead.release}, this is ${releaseOf()}: an upgrade or a rollback needs the platform store`;
  }
  const posture = keyPostureOf(localReader(config));
  if (posture == null || posture !== markRead.posture) {
    return 'the key settings changed since the last checked start (auth.keyRoot, auth.keyRootPrevious, auth.accessTokensKey, ' +
      'the keys of the TOTP secrets, transfer identities or erasure ledger, core.id)';
  }
  return null;
}

/**
 * The master's start was checked against the platform store (its key-root
 * check matched, its boot completed): its writes of the file carry a fresh
 * mark from now on, and the file is written now. Answers the write (or
 * `failed` without a usable root).
 */
export function noteCheckedStart (config: Pick<LocalConfig, 'get' | 'getLocal'>, now: number = Date.now()): WriteResult {
  const posture = keyPostureOf(localReader(config));
  if (posture == null) return 'failed';
  markInEffect = { posture, release: releaseOf(), at: now };
  return writeBootCache(config);
}

/** The master started while the store did not answer (on the mark read): its writes of the file keep that mark. */
export function carryCheckedMark (): void {
  markInEffect = markRead == null ? null : { ...markRead };
}

/**
 * A start or a re-check refused by the key-root check: the mark leaves the
 * file (rewritten without it, same values, or removed when that fails), and
 * this process's later writes carry none. Answers what was done. Never throws.
 */
export function revokeCheckedStart (config: Pick<LocalConfig, 'get' | 'getLocal'>): 'revoked' | 'removed' | 'none' {
  markInEffect = null;
  const file = cacheFilePath(config);
  if (file == null) return 'none';
  try {
    const read = readCacheFile(config, file);
    if (read == null) return 'none';
    if ('problem' in read) {
      // A file of another user is not touched; any other file that fails its checks has no usable mark.
      return 'none';
    }
    if (read.content.checked === undefined) return 'none';
    const key = macKey(config);
    if (key == null || read.signedUnderPrevious === true) throw new Error('not signed again here');
    const { mac, writtenAt, checked, ...body } = read.content;
    writeFile(file, key, body);
    return 'revoked';
  } catch {
    try {
      return removeBootCache(config, file) ? 'removed' : 'none';
    } catch (err) {
      logger.error(`[platform-config-cache] ${file}: the mark of the last checked start could not be removed (${(err as Error).message}): remove the file`);
      return 'none';
    }
  }
}

/** Tests only: forget the state of this process. */
export function resetBootCacheStateForTests (): void {
  forgetProcessState(null);
  markInEffect = null;
  writeWarned = false;
  staleWarned = false;
}
