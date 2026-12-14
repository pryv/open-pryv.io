/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { getLogger, STORE_CACHE_SCOPE } from '@pryv/boiler';
import { defOf, valueErrors, rowNotApplied, configStoreSettings, isValidKeyName, appliedRows, configPath, loadedState } from './index.ts';
import type { ScopedConfig, Entry, Family, LocalConfig } from './index.ts';

/**
 * The boot cache of the platform configuration: a copy, on this core's disk,
 * of the platform store's rows this core applied at its last load, which
 * every process of the core reads when it starts, before the store answers.
 *
 * - It gives the keys read before the store answers (`KeyDef.early`: the
 *   integrity switches, the content indexes, the log levels) the value of
 *   their row, and keeps a core that restarts while the store does not
 *   answer on its last applied configuration instead of its files alone.
 * - It is held in the `store-cache` scope (below the rows, above the files),
 *   emptied as soon as the store answered (`loadScope`): the rows hold the
 *   truth from then on, a row removed meanwhile does not survive in memory.
 * - Written by the master only (`master.ts`): after its boot load (before it
 *   forks a worker), before a restart of the workers, and after each later
 *   load. Never a key marked `sensitive`. Mode 600, written to a temporary
 *   file then renamed.
 * - Read by the master and the API, HFS and previews workers at their start
 *   (a boiler `lateSync` step), never under `skipOverrideConfig` (tests).
 *   Each entry is judged again as a row is at load, with what is
 *   synchronous: a key of this release and of its family, its schema and
 *   value check, then this core's `platform.configStore` (ignore, pins), the
 *   floor against the files as they are now, the key's local check. So the
 *   cache never holds a value a row could not, and a file line tightened
 *   since wins. What the boot checks still refuse is dropped by them
 *   (config-validation.js): a cached value never stops a boot.
 * - `mac`: an HMAC keyed from `auth.adminAccessKey` and this core's id. It
 *   detects a truncated or hand-edited file, or one copied from another core
 *   or platform. It is not a security boundary: whoever can write the data
 *   directory can read this core's configuration files and the store's
 *   credentials, and so write the rows themselves. A file that fails a check
 *   is ignored (one warning), and so is one that is not a regular file of
 *   this process's user, not writable by anyone else.
 * - `platform.configStore.ignore: true`: nothing read, nothing written, the
 *   file removed by the master at its start. `platform.configStore.cacheFile:
 *   false`: no cache at all.
 */

export const CACHE_VERSION = 1;
export const CACHE_FILE_NAME = 'platform-config-cache.json';
/** A file larger than this is not read. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAC_INFO = 'pryv-platform-config-cache:';

const logger = getLogger('platform-config-cache');

/** What this module reads and writes of the configuration (a boiler `Config`). */
export type CacheConfig = LocalConfig & Pick<ScopedConfig, 'replaceScopeConfig'>;

/** The file's content: the values by family, keys sorted. */
export type BootCacheContent = {
  v: number;
  coreId: string;
  release: string;
  rev: number;
  writtenAt: number;
  platform: Record<string, unknown>;
  core: Record<string, unknown>;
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
  /** Why the file was not used, or null. */
  problem: string | null;
};

type CachedEntry = { family: Family; key: string; value: unknown };

let state: BootCacheState = emptyState(null);
/** The entries in the `store-cache` scope (what `dropCachedKeys` rebuilds it from). */
let current: CachedEntry[] = [];

function emptyState (file: string | null): BootCacheState {
  return { path: file, present: false, rev: null, writtenAt: null, usedAtBoot: false, keys: { platform: [], core: [] }, dropped: [], problem: null };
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

/**
 * The cache file: `platform.configStore.cacheFile` (a path), else
 * `platform-config-cache.json` beside the user data root
 * (`storages.engines.sqlite.path`); null when it is `false` or no path is
 * known. Read from this core's own configuration only.
 */
export function cacheFilePath (config: Pick<LocalConfig, 'get' | 'getLocal'>): string | null {
  const raw = readLocal(config, 'platform:configStore:cacheFile');
  if (raw === false || raw === 'false') return null;
  if (typeof raw === 'string' && raw.trim() !== '') return path.resolve(raw);
  const root = readLocal(config, 'storages:engines:sqlite:path');
  if (typeof root !== 'string' || root === '' || root.includes('REPLACE')) return null;
  return path.join(path.dirname(path.resolve(root)), CACHE_FILE_NAME);
}

function ownCoreId (config: Pick<LocalConfig, 'get' | 'getLocal'>): string {
  const id = readLocal(config, 'core:id');
  return typeof id === 'string' && id !== '' ? id : 'single';
}

/** The key of the `mac` (from `auth.adminAccessKey` and this core's id), null without an admin key. */
function macKey (config: Pick<LocalConfig, 'get' | 'getLocal'>): Buffer | null {
  const adminKey = readLocal(config, 'auth:adminAccessKey');
  if (typeof adminKey !== 'string' || adminKey === '' || adminKey.includes('REPLACE')) return null;
  return Buffer.from(hkdfSync('sha256', adminKey, Buffer.alloc(0), MAC_INFO + ownCoreId(config), 32));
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
function releaseOf (): string {
  if (release == null) {
    try {
      const pkg = JSON.parse(fs.readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
      release = typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch {
      release = 'unknown';
    }
  }
  return release as string;
}

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The content of the cache file, checked (a regular file of this process's
 * user that nobody else may write, not too large, JSON of the expected shape,
 * version, this core's id, `mac`), or why it is not used.
 */
export function readCacheFile (config: Pick<LocalConfig, 'get' | 'getLocal'>, file: string): { content: BootCacheContent } | { problem: string } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { problem: 'unreadable (' + (err as Error).message + ')' };
  }
  if (!stat.isFile()) return { problem: 'not a regular file' };
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return { problem: 'not owned by the user this process runs as' };
  if ((stat.mode & 0o022) !== 0) return { problem: 'writable by other users (the core writes it with mode 600)' };
  if (stat.size > MAX_FILE_BYTES) return { problem: 'too large' };
  let content: unknown;
  try {
    content = JSON.parse(fs.readFileSync(file, 'utf8'));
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
  if (key == null) return { problem: 'no auth.adminAccessKey to check it with' };
  const { mac, ...rest } = content as BootCacheContent;
  const expected = Buffer.from(macOf(key, rest), 'hex');
  const given = /^[0-9a-f]{64}$/.test(mac) ? Buffer.from(mac, 'hex') : Buffer.alloc(0);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { problem: 'its mac does not match (edited, truncated, or written by another core or platform)' };
  }
  return { content: content as BootCacheContent };
}

/**
 * The entries of `content` this core may apply now, judged as a row is at
 * load with what is synchronous (see the module comment), and the others.
 */
export function judgeCache (config: LocalConfig, content: Pick<BootCacheContent, 'platform' | 'core'>): { entries: CachedEntry[]; refused: Array<{ id: string; why: string }> } {
  const settings = configStoreSettings(config);
  const entries: CachedEntry[] = [];
  const refused: Array<{ id: string; why: string }> = [];
  for (const family of ['platform', 'core'] as const) {
    for (const key of Object.keys(content[family]).sort()) {
      const value = content[family][key];
      const id = family + ':' + key;
      const def = isValidKeyName(key) ? defOf(family, key) : null;
      if (def == null) { refused.push({ id, why: 'not a key of this release' }); continue; }
      if (def.sensitive) { refused.push({ id, why: 'a sensitive key is never cached' }); continue; }
      let why: string | null;
      try {
        why = valueErrors(key, value, family) != null ? 'value refused by the schema' : rowNotApplied(config, { key, value }, settings, family)?.detail ?? null;
      } catch (err) {
        why = 'the check failed (' + (err as Error).message + ')';
      }
      if (why != null) { refused.push({ id, why }); continue; }
      entries.push({ family, key, value });
    }
  }
  return { entries, refused };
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

/**
 * Reads the cache file into the `store-cache` scope (the boiler `lateSync`
 * step of the server processes). Never throws: a file that cannot be used is
 * ignored with one warning, the process boots on its files. `opts.path`: the
 * file (tests), instead of `cacheFilePath`.
 */
export function loadBootCache (config: CacheConfig, opts: { path?: string } = {}): BootCacheState {
  const file = opts.path ?? cacheFilePath(config);
  state = emptyState(file);
  current = [];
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
    const judged = judgeCache(config, content);
    state.dropped = judged.refused.map((r) => r.id);
    fillScope(config, judged.entries);
    state.usedAtBoot = true;
    if (judged.refused.length > 0) {
      later(() => logger.warn(`[platform-config-cache-dropped] cached ${judged.refused.map((r) => `${r.id} (${r.why})`).join(', ')}: left out, the files' values stay`));
    }
  } catch (err) {
    state.problem = 'the cache could not be read (' + (err as Error).message + ')';
    current = [];
    try { config.replaceScopeConfig(STORE_CACHE_SCOPE, {}); } catch { /* scope left as it was */ }
    later(() => logger.warn(`[platform-config-cache-invalid] ${String(file)} ignored: ${state.problem}`));
  }
  return bootCacheState();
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
  state.dropped.push(...ids);
  logger.warn(`[platform-config-cache-dropped] cached ${ids.join(', ')}: left out (${why}), the files' values stay until the platform store answers`);
  return ids;
}

/** Empties the `store-cache` scope (the store answered, or the boot checks refuse what the cache gives). */
export function clearCacheScope (config: CacheConfig, why?: string): string[] {
  const ids = current.map((e) => e.family + ':' + e.key);
  current = [];
  config.replaceScopeConfig(STORE_CACHE_SCOPE, {});
  state.keys = { platform: [], core: [] };
  if (why != null && ids.length > 0) {
    state.dropped.push(...ids);
    logger.warn(`[platform-config-cache-dropped] every cached value left out (${why}): this process starts on its files until the platform store answers`);
  }
  return ids;
}

let writeWarned = false;
let tmpCounter = 0;

export type WriteResult = 'written' | 'unchanged' | 'disabled' | 'ignored' | 'nothing-to-cache' | 'failed';

function sortedValues (entries: Entry[], family: Family): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of [...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    if (defOf(family, e.key)?.sensitive === true) continue;
    out[e.key] = e.value;
  }
  return out;
}

/** Writes `content` (its `mac` computed here) atomically, mode 600. */
function writeFile (file: string, key: Buffer, body: Omit<BootCacheContent, 'mac' | 'writtenAt'>): void {
  const unsigned = { ...body, writtenAt: Date.now() };
  const content: BootCacheContent = { ...unsigned, mac: macOf(key, unsigned) };
  const tmp = `${file}.${process.pid}.${tmpCounter++}.tmp`;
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
}

/**
 * Writes what this process's last load applied (the master, see `master.ts`).
 * Nothing while the store never held a row (an upgrade writes nothing), under
 * `ignore`, without a file or an admin key; an unchanged content is not
 * rewritten. A failure is a warning (once per process), never thrown.
 */
export function writeBootCache (config: Pick<LocalConfig, 'get' | 'getLocal'>): WriteResult {
  const file = cacheFilePath(config);
  if (file == null) return 'disabled';
  if (configStoreSettings(config).ignore) return 'ignored';
  const applied = appliedRows();
  if (applied == null || (applied.rev === 0 && applied.platform.length === 0 && applied.core.length === 0)) return 'nothing-to-cache';
  try {
    const key = macKey(config);
    if (key == null) throw new Error('no auth.adminAccessKey to sign it with');
    const body = { v: CACHE_VERSION, coreId: ownCoreId(config), release: releaseOf(), rev: applied.rev, platform: sortedValues(applied.platform, 'platform'), core: sortedValues(applied.core, 'core') };
    const existing = readCacheFile(config, file);
    if (existing != null && 'content' in existing) {
      const { mac, writtenAt, ...was } = existing.content;
      if (canonical(was) === canonical(body)) return 'unchanged';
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
 * this core's shell), signed again; answers whether the file held it. A file
 * that fails its checks is left as it is (it is not read anyway).
 */
export function removeCachedKey (config: Pick<LocalConfig, 'get' | 'getLocal'>, family: Family, key: string): boolean {
  const file = cacheFilePath(config);
  if (file == null) return false;
  const read = readCacheFile(config, file);
  if (read == null || 'problem' in read) return false;
  if (!Object.prototype.hasOwnProperty.call(read.content[family], key)) return false;
  const macK = macKey(config);
  if (macK == null) return false;
  const { mac, writtenAt, ...body } = read.content;
  const values = { ...body[family] };
  delete values[key];
  writeFile(file, macK, { ...body, [family]: values });
  return true;
}

/** The cache file as a command line shows it (`bin/platform-config.js cache show`). */
export function describeCacheFile (config: Pick<LocalConfig, 'get' | 'getLocal'>): {
  path: string | null;
  present: boolean;
  problem: string | null;
  rev?: number;
  writtenAt?: number;
  release?: string;
  entries?: Array<{ family: Family; key: string; value?: unknown; known: boolean }>;
} {
  const file = cacheFilePath(config);
  if (file == null) return { path: null, present: false, problem: 'the cache is off (platform.configStore.cacheFile: false, or no data directory)' };
  const read = readCacheFile(config, file);
  if (read == null) return { path: file, present: false, problem: null };
  if ('problem' in read) return { path: file, present: true, problem: read.problem };
  const entries: Array<{ family: Family; key: string; value?: unknown; known: boolean }> = [];
  for (const family of ['platform', 'core'] as const) {
    for (const key of Object.keys(read.content[family]).sort()) {
      const def = isValidKeyName(key) ? defOf(family, key) : null;
      // The value of a key this release does not know (or a sensitive one) is not shown.
      if (def == null || def.sensitive) entries.push({ family, key, known: false });
      else entries.push({ family, key, value: read.content[family][key], known: true });
    }
  }
  return { path: file, present: true, problem: null, rev: read.content.rev, writtenAt: read.content.writtenAt, release: read.content.release, entries };
}

/** Tests only: forget the state of this process. */
export function resetBootCacheStateForTests (): void {
  state = emptyState(null);
  current = [];
}
