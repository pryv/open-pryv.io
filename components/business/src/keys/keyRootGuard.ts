/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The key-root check: a row of the platform store, `key-root/check`, records
 * the check value (see `keyRoot.ts` `keyRootCheck`) of the root the
 * platform's data is written under. A core whose root does not match refuses
 * to start: without it, a changed `auth.adminAccessKey` (no `auth.keyRoot`)
 * or a root that differs between cores would make TOTP codes, stored tokens
 * and the observability credentials fail, some of them silently.
 *
 * The row is the same for every core. The first core to start writes it
 * (insert-if-absent, so two cores starting together converge); command-line
 * tools that derive keys from the root verify it and never write it
 * (`keyRootBeforeTool`). A release without the check ignores the row.
 * `checks` is a list so that a declared change of root can hold two values.
 * After a match, each core start also writes its progress row
 * (`key-root/core/<coreId>`): the root it runs under and its release.
 */

import { readKeyRoot, readKeyRootPrevious, keyRootCheck } from './keyRoot.ts';
import type { KeyRootSource } from './keyRoot.ts';

type ConfigReader = { get: (key: string) => unknown };

const KEY_ROOT_CHECK_PREFIX = 'key-root/';
const KEY_ROOT_CHECK_NAME = 'check';
export const KEY_ROOT_CHECK_ROW = KEY_ROOT_CHECK_PREFIX + KEY_ROOT_CHECK_NAME;
/**
 * The progress rows, one per core: `key-root/core/<coreId>`, written by each
 * core start after a match (never by a tool). They tell which root each core
 * runs under and on which release; a release without them ignores them.
 */
export const KEY_ROOT_PROGRESS_PREFIX = KEY_ROOT_CHECK_PREFIX + 'core/';
const ROW_VERSION = 1;

export type KeyRootCheckRow = { v: number; checks: string[]; writtenAt: number; coreId: string | null };
/** A progress row: this core's check value, its previous root's (null: none), its release, the time of the start. */
export type KeyRootProgressRow = { v: number; check: string; previous: string | null; release: string | null; at: number };

/**
 * The platform store primitives the check uses (the raw platform engines have
 * them). `getCoreRow` reads at the store's strongest consistency (rqlite
 * `strong`, the claim read-back level); the start reads the row with it when
 * the store has it. `setPlatformKv` writes the progress row of the core
 * (skipped when absent).
 */
export type KeyRootKv = {
  getPlatformKv (key: string): Promise<string | null>;
  setPlatformKvIfAbsent (key: string, value: string): Promise<boolean>;
  getCoreRow? (prefix: string, key: string): Promise<string | null>;
  setPlatformKv? (key: string, value: string): Promise<void>;
};

/** The key of the progress row of a core (`single` for a single core). */
export function keyRootProgressRowKey (coreId: string | null): string {
  return KEY_ROOT_PROGRESS_PREFIX + (coreId == null || coreId === '' ? 'single' : coreId);
}

async function readCheckRow (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, strong: boolean): Promise<string | null> {
  if (strong && typeof kv.getCoreRow === 'function') return await kv.getCoreRow(KEY_ROOT_CHECK_PREFIX, KEY_ROOT_CHECK_NAME);
  return await kv.getPlatformKv(KEY_ROOT_CHECK_ROW);
}

/** A stored row, or null when the value is not one. */
export function parseCheckRow (value: unknown): KeyRootCheckRow | null {
  if (typeof value !== 'string') return null;
  let row: Record<string, unknown>;
  try { row = JSON.parse(value); } catch { return null; }
  if (row == null || typeof row !== 'object' || row.v !== ROW_VERSION || !Array.isArray(row.checks)) return null;
  if (!row.checks.every((c) => typeof c === 'string')) return null;
  return row as unknown as KeyRootCheckRow;
}

/** The name of the error of a root that is not the platform's. */
export const KEY_ROOT_MISMATCH_ERROR_NAME = 'KeyRootMismatchError';

function mismatchReason (source: KeyRootSource): string {
  return source === 'adminAccessKey'
    ? 'auth.keyRoot is not set and auth.adminAccessKey is not the value the data was written under (changed, or differs ' +
      'between cores): set auth.keyRoot to the previous value of auth.adminAccessKey, or put that value back in auth.adminAccessKey.'
    : 'auth.keyRoot is not the value the data was written under (changed, or differs between cores): set it to the value the ' +
      'other cores hold (on an upgraded platform, the former value of auth.adminAccessKey).';
}

/** The check values the platform row records (read-only, strong read); null when there is no readable row. */
export async function recordedKeyRootChecks (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>): Promise<string[] | null> {
  return parseCheckRow(await readCheckRow(kv, true))?.checks ?? null;
}

/**
 * Added to a mismatch when `auth.keyRootPrevious` holds the root the platform
 * records: the configuration of a change of root, which this release cannot
 * declare.
 */
export const KEY_ROOT_CHANGE_NOT_DECLARED = 'auth.keyRootPrevious holds the root this platform records, but no change of ' +
  'the key root is declared, and this release cannot declare one: put that value back in auth.keyRoot and remove ' +
  'auth.keyRootPrevious.';

/** The warning of an `auth.keyRootPrevious` that the platform row does not record. */
export const KEY_ROOT_PREVIOUS_NOT_RECORDED = 'auth.keyRootPrevious is not a key root this platform records: remove it ' +
  '(while it is set, transfer links made under it are still accepted).';

/**
 * The refusal of a first recording while `auth.keyRootPrevious` is set: the
 * configuration says the data is under another root, so the root in effect is
 * not recorded.
 */
export const KEY_ROOT_PREVIOUS_BEFORE_RECORDING = 'key root: the platform has not recorded its key root yet, and ' +
  'auth.keyRootPrevious is set. Refusing to start: start once without auth.keyRootPrevious, with auth.keyRoot set to the ' +
  'root the data is under.';

function previousSentence (previous: KeyRootPrevious | undefined): string {
  return previous === 'recorded' ? ' ' + KEY_ROOT_CHANGE_NOT_DECLARED : '';
}

/** The operator message of a root that is not the platform's. */
export function keyRootMismatchMessage (source: KeyRootSource, previous?: KeyRootPrevious): string {
  return 'key root: the key root of this core is not the one this platform\'s data was written under. ' + mismatchReason(source) +
    previousSentence(previous) +
    ' Refusing to start: stored tokens, TOTP secrets, the erasure ledger and other keys derived from it would not match.';
}

/** The message of a command-line tool refused on a root that is not the platform's. */
export function keyRootToolMessage (tool: string, source: KeyRootSource, previous?: KeyRootPrevious): string {
  return tool + ': the key root of this configuration is not the one this platform\'s data was written under. ' +
    mismatchReason(source) + previousSentence(previous) + ' Refusing to run: stored tokens, TOTP secrets, the erasure ledger and ' +
    'other keys derived from it would be read or written under the wrong keys. `node bin/keys.js status` shows the key root and the platform row.';
}

/** `auth.keyRootPrevious` against the row: `recorded` (its check is in the row) or `not-recorded`. */
export type KeyRootPrevious = 'recorded' | 'not-recorded';

export type KeyRootStatus = {
  /** `absent`: no row yet; `match` / `mismatch`; `no-root`: no root set here; `unreadable`: a row that is not one. */
  state: 'absent' | 'match' | 'mismatch' | 'no-root' | 'unreadable';
  source: KeyRootSource | null;
  check: string | null;
  /** Only when `auth.keyRootPrevious` is set and the row was read. */
  previous?: KeyRootPrevious;
};

/** Read-only: how this configuration's root compares with the row (`strong`: read at the strongest consistency). */
export async function verifyKeyRoot (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, config: ConfigReader, options: { strong?: boolean } = {}): Promise<KeyRootStatus> {
  const root = readKeyRoot(config);
  if (root == null) return { state: 'no-root', source: null, check: null };
  const check = keyRootCheck(root.ikm);
  const stored = await readCheckRow(kv, options.strong === true);
  if (stored == null) return { state: 'absent', source: root.source, check };
  const row = parseCheckRow(stored);
  if (row == null) return { state: 'unreadable', source: root.source, check };
  const status: KeyRootStatus = { state: row.checks.includes(check) ? 'match' : 'mismatch', source: root.source, check };
  const previous = readKeyRootPrevious(config);
  if (previous != null) status.previous = row.checks.includes(keyRootCheck(previous.ikm)) ? 'recorded' : 'not-recorded';
  return status;
}

/**
 * The check of a core start, before it serves: writes the row when there is
 * none (refused while `auth.keyRootPrevious` is set), throws (`name === 'KeyRootMismatchError'`) when this core's root is
 * not the recorded one, and throws too when the row is still absent after
 * another core's write won (never a silent pass). Reads at the strongest
 * consistency. A row that is not one (bad JSON, or a version of a later
 * release read after a rollback) is reported and left alone.
 */
export async function keyRootAtBoot (opts: {
  kv: KeyRootKv;
  config: ConfigReader;
  coreId: string | null;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  now?: number;
  /** The release of this core, recorded in its progress row. */
  release?: string | null;
}): Promise<KeyRootStatus> {
  const { kv, config, coreId, log, warn } = opts;
  let status = await verifyKeyRoot(kv, config, { strong: true });
  if (status.state === 'absent' && status.check != null) {
    // The configuration says the data is under another root: never record this one.
    if (readKeyRootPrevious(config) != null) {
      const err = new Error(KEY_ROOT_PREVIOUS_BEFORE_RECORDING);
      err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
      throw err;
    }
    const row: KeyRootCheckRow = { v: ROW_VERSION, checks: [status.check], writtenAt: opts.now ?? Date.now(), coreId };
    if (await kv.setPlatformKvIfAbsent(KEY_ROOT_CHECK_ROW, JSON.stringify(row))) {
      log(`[key-root] recorded the key root of this platform (from ${status.source === 'keyRoot' ? 'auth.keyRoot' : 'auth.adminAccessKey'})`);
      status = { ...status, state: 'match' };
    } else {
      // Another core wrote it meanwhile: compare with its row.
      status = await verifyKeyRoot(kv, config, { strong: true });
      if (status.state === 'absent') {
        throw new Error('key root: the platform store did not return the key-root row after another core wrote it; start again.');
      }
    }
  }
  if (status.state === 'mismatch') {
    const err = new Error(keyRootMismatchMessage(status.source ?? 'adminAccessKey', status.previous));
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  if (status.state === 'unreadable') warn(`[key-root] the platform store row ${KEY_ROOT_CHECK_ROW} is not readable: the key root of this core is not checked.`);
  if (status.state === 'no-root') warn('[key-root] no key root is set (auth.keyRoot, auth.adminAccessKey): not checked.');
  if (status.previous === 'not-recorded') warn('[key-root] ' + KEY_ROOT_PREVIOUS_NOT_RECORDED);
  if (status.state === 'match' && status.check != null) await writeProgressRow(opts, status.check, status.previous);
  return status;
}

/**
 * The progress row of this core, after a match; a failure is a warning, never
 * a refusal. The previous root's check value is written only when the platform
 * row records it (a stray value never lands in the store).
 */
async function writeProgressRow (opts: { kv: KeyRootKv; config: ConfigReader; coreId: string | null; warn: (msg: string) => void; now?: number; release?: string | null }, check: string, previousStatus: KeyRootPrevious | undefined): Promise<void> {
  if (typeof opts.kv.setPlatformKv !== 'function') return;
  const key = keyRootProgressRowKey(opts.coreId);
  try {
    const previous = previousStatus === 'recorded' ? readKeyRootPrevious(opts.config) : null;
    const row: KeyRootProgressRow = {
      v: ROW_VERSION,
      check,
      previous: previous == null ? null : keyRootCheck(previous.ikm),
      release: opts.release ?? null,
      at: opts.now ?? Date.now()
    };
    await opts.kv.setPlatformKv(key, JSON.stringify(row));
  } catch (err) {
    opts.warn(`[key-root] the progress row ${key} could not be written (${(err as Error).message}): this core's root is still checked.`);
  }
}

/** A stored progress row, or null when the value is not one. */
export function parseProgressRow (value: unknown): KeyRootProgressRow | null {
  if (typeof value !== 'string') return null;
  let row: Record<string, unknown>;
  try { row = JSON.parse(value); } catch { return null; }
  if (row == null || typeof row !== 'object' || row.v !== ROW_VERSION || typeof row.check !== 'string') return null;
  return row as unknown as KeyRootProgressRow;
}

/**
 * The check of a command-line tool that derives keys from the root, before it
 * acts: read-only, it never writes the row (the first core start does).
 * Throws (`name === 'KeyRootMismatchError'`) when the root of this
 * configuration is not the recorded one, and when this configuration has no
 * root at all while the platform has recorded one (a core without a root does
 * not start either: its configuration validation refuses a missing admin
 * key). A missing row (no core of this release has started yet) lets the tool
 * run, with a note; a row that is not one is reported and lets it run, as at a
 * core start.
 */
export async function keyRootBeforeTool (opts: {
  kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>;
  config: ConfigReader;
  tool: string;
  warn?: (msg: string) => void;
}): Promise<KeyRootStatus> {
  const warn = opts.warn ?? ((msg: string) => process.stderr.write(msg + '\n'));
  if (opts.kv == null) throw new Error(opts.tool + ': the platform store is not initialised, the key root cannot be checked');
  const status = await verifyKeyRoot(opts.kv, opts.config, { strong: true });
  if (status.state === 'mismatch') {
    const err = new Error(keyRootToolMessage(opts.tool, status.source ?? 'adminAccessKey', status.previous));
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  if (status.previous === 'not-recorded') warn(`${opts.tool}: ${KEY_ROOT_PREVIOUS_NOT_RECORDED}`);
  if (status.state === 'no-root') {
    if (await readCheckRow(opts.kv, true) != null) {
      const err = new Error(opts.tool + ': no key root is set (neither auth.keyRoot nor auth.adminAccessKey) while this platform ' +
        'has recorded one. Refusing to run: run the tool with the configuration of a core of this platform.');
      err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
      throw err;
    }
    warn(`${opts.tool}: no key root is set (auth.keyRoot, auth.adminAccessKey): not checked.`);
  }
  if (status.state === 'absent') warn(`${opts.tool}: the platform has not recorded its key root yet (no core of this release has started): the key root is not checked.`);
  if (status.state === 'unreadable') warn(`${opts.tool}: the platform store row ${KEY_ROOT_CHECK_ROW} is not readable: the key root is not checked.`);
  return status;
}
