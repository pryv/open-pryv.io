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
 * After a match, each core start also writes its progress row
 * (`key-root/core/<coreId>`): the root it runs under and its release.
 *
 * A declared change of root (`bin/keys.js change-root`, the only caller of
 * `declareKeyRootChange` and `settleKeyRootChange`): the row keeps `v: 1`
 * and holds both check values, `checks: [from, to]`, plus a `change` object
 * an earlier release ignores; a core of either root matches. `finish` writes
 * `[to]` back (with one line of history, `changed`), `abort` `[from]`; the
 * history of an earlier change is kept through a later `begin` and `abort`
 * (the pins stay required). Each write is a compare-and-set on the row as
 * read, read back at the strongest consistency.
 *
 * Each read of the row also notes, for this process, the check values it
 * records (`noteRecordedKeyRoots`): the platform rows are read under
 * `auth.keyRootPrevious` only while it is one of them.
 *
 * During a change, and after it while `auth.keyRootPrevious` is still set,
 * each core's auto-deletion sweep mails once more the transfer links made
 * under another link key, and reports in its transfer-links row
 * (`key-root/links/<coreId>`) how many transfers still wait for theirs; once
 * it no longer holds `auth.keyRootPrevious` after a finished change, its row
 * says `released` (with what was still waiting then). A report made before
 * the core's last start, or a `released` row of an earlier change, is never
 * counted.
 */

import { readKeyRoot, readKeyRootPrevious, keyRootCheck, describeKeyRoot, noteRecordedKeyRoots, KEY_ROOT_UNSET_PROBLEM } from './keyRoot.ts';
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

/** A declared change of root: the check values it goes from and to, when and from which core it was declared. */
export type KeyRootChange = { from: string; to: string; startedAt: number; by: string | null };
export type KeyRootCheckRow = {
  v: number;
  checks: string[];
  writtenAt: number;
  coreId: string | null;
  /** While a change is declared (both values in `checks`). */
  change?: KeyRootChange;
  /**
   * After a finished change: the root the platform ran under before; kept
   * through a later `begin` and its `abort`, replaced by a later `finish`.
   * `origin` (only when it differs from `from`): the root before the first
   * change, whose derived keys the pins hold.
   */
  changed?: { from: string; at: number; origin?: string };
};
/** A progress row: this core's check value, its previous root's (null: none), its release, the time of the start. */
export type KeyRootProgressRow = { v: number; check: string; previous: string | null; release: string | null; at: number };

/**
 * The platform store primitives the check uses (the raw platform engines have
 * them). `getCoreRow` reads at the store's strongest consistency (rqlite
 * `strong`, the claim read-back level); the start reads the row with it when
 * the store has it. `setPlatformKv` writes the progress row of the core
 * (skipped when absent). `replacePlatformKvIfValue` and
 * `listPlatformKvEntries`: a declared change (its writes, the progress rows).
 */
export type KeyRootKv = {
  getPlatformKv (key: string): Promise<string | null>;
  setPlatformKvIfAbsent (key: string, value: string): Promise<boolean>;
  getCoreRow? (prefix: string, key: string): Promise<string | null>;
  setPlatformKv? (key: string, value: string): Promise<void>;
  replacePlatformKvIfValue? (key: string, expected: string, next: string | null): Promise<boolean>;
  listPlatformKvEntries? (prefix: string): Promise<Array<{ key: string; value: string }>>;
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

/** The declared change of a row, or null (none, or not one: both values must be in `checks`). */
export function changeOf (row: KeyRootCheckRow | null): KeyRootChange | null {
  const c = row?.change as Partial<KeyRootChange> | undefined;
  if (row == null || c == null || typeof c !== 'object') return null;
  if (typeof c.from !== 'string' || typeof c.to !== 'string' || c.from === c.to) return null;
  if (!row.checks.includes(c.from) || !row.checks.includes(c.to)) return null;
  return { from: c.from, to: c.to, startedAt: typeof c.startedAt === 'number' ? c.startedAt : 0, by: typeof c.by === 'string' ? c.by : null };
}

/** The history line of a row (a finished change), or null. */
function changedOf (row: KeyRootCheckRow | null): { from: string; at: number; origin?: string } | null {
  const c = row?.changed as Partial<NonNullable<KeyRootCheckRow['changed']>> | undefined;
  if (c == null || typeof c !== 'object' || typeof c.from !== 'string') return null;
  return { from: c.from, at: typeof c.at === 'number' ? c.at : 0, ...(typeof c.origin === 'string' ? { origin: c.origin } : {}) };
}

/**
 * The check value of the root whose derived keys the pins hold: the root
 * before the first change of the row's history, else the `from` of the
 * declared change; null when the row has neither.
 */
function pinsFromOf (row: KeyRootCheckRow | null): string | null {
  const changed = changedOf(row);
  if (changed != null) return changed.origin ?? changed.from;
  return changeOf(row)?.from ?? null;
}

/**
 * Reads the row (default consistency) and notes the check values it records
 * for this process (see `noteRecordedKeyRoots`); nothing noted when the store
 * does not answer or the row is absent or not one. For the loads of the
 * platform configuration, before they open the platform rows.
 *
 * A failed read keeps the view noted before (and a process whose reads all
 * failed keeps the setting as it is). The read is at the default consistency:
 * a follower may answer the row from before a `finish` for one load. Both
 * are bounded by the next load, which reads the row again.
 */
export async function noteKeyRootRow (kv: Pick<KeyRootKv, 'getPlatformKv'>): Promise<void> {
  let row: KeyRootCheckRow | null = null;
  try {
    row = parseCheckRow(await kv.getPlatformKv(KEY_ROOT_CHECK_ROW));
  } catch {
    return;
  }
  if (row != null) noteRecordedKeyRoots(row.checks);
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
 * records: the configuration of a change of root that is not declared yet.
 */
export const KEY_ROOT_CHANGE_NOT_DECLARED = 'auth.keyRootPrevious holds the root this platform records, but no change of ' +
  'the key root is declared: run `node bin/keys.js change-root begin` with this configuration (it checks the pins and ' +
  'the cores first), or put that value back in auth.keyRoot and remove auth.keyRootPrevious.';

/** Added to a mismatch when this core runs under the root a finished change left (a core forgotten by the change). */
export const KEY_ROOT_CHANGED_FROM_THIS_ROOT = 'This platform changed its key root (`node bin/keys.js change-root finish`) and ' +
  'this core still runs under a former one: set auth.keyRoot to the new root and auth.keyRootPrevious to the current ' +
  'value, run `node bin/access-tokens.js rekey --from-key-root-previous` with the core stopped, then start.';

/** The warning of an `auth.keyRootPrevious` that the platform row does not record. */
export const KEY_ROOT_PREVIOUS_NOT_RECORDED = 'auth.keyRootPrevious is not a key root this platform records (the change of ' +
  'root is finished, or the value is wrong): no platform secret row, telemetry header nor boot cache is read under it ' +
  'any more (a boot cache signed under it, read before the store at the start, is dropped at the key-root check); remove it once `node bin/keys.js change-root status` shows no account transfer waiting for its links ' +
  'mailed again (while it is set, the links made under it are still accepted).';

/** The log line of a core still under the former root while a change is declared. */
export const KEY_ROOT_CHANGE_FROM_INFO = 'a change of the key root is declared; this core still runs under the previous root.';

/** The warning of a core under the new root without `auth.keyRootPrevious` while a change is declared. */
export const KEY_ROOT_CHANGE_NO_PREVIOUS = 'a change of the key root is declared and this core has no auth.keyRootPrevious: ' +
  'platform rows still sealed under the previous root do not open here (set auth.keyRootPrevious until ' +
  '`node bin/keys.js change-root finish`).';

/**
 * The error id of a write of a row sealed under the key root (a platform
 * secret row, the telemetry headers) refused while a change of the key root
 * is declared (HTTP 409).
 */
export const KEY_ROOT_CHANGE_WRITE_REFUSED_ID = 'platform-config-key-root-change-declared';

/**
 * Why such a write is refused while a change is declared: `what` names the
 * row, `force` how to write it anyway (the API parameter, or the command
 * line option), `sealed` how the row is sealed (an import writes objects
 * sealed elsewhere as they are).
 */
export function keyRootChangeWriteMessage (what: string, force: string, sealed: string = 'would be sealed under the key root of the core that writes it'): string {
  return `A change of the key root is declared: ${what} ${sealed}, ` +
    'and the cores still running under the other root cannot open it until they are switched (they keep applying their ' +
    'earlier value, or send no telemetry header). Write it once the change is finished (`node bin/keys.js change-root ' +
    `status\`), or ${force} to write it now knowingly (recorded in the trail).`;
}

/** The warning of such a write forced during a declared change. */
export const KEY_ROOT_CHANGE_FORCED_WARNING = 'written during a declared change of the key root (forced): the cores still running ' +
  'under the other root cannot open it until they are switched.';

/** Whether the platform row declares a change of the key root (strongest read when the store has it). */
export async function keyRootChangeDeclared (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>): Promise<boolean> {
  return changeOf(parseCheckRow(await readCheckRow(kv, true))) != null;
}

/** The name of the error of a declared change that a step refuses (`declareKeyRootChange`, `settleKeyRootChange`). */
export const KEY_ROOT_CHANGE_ERROR_NAME = 'KeyRootChangeError';

function changeError (problems: string[]): Error {
  const err = new Error('key root change refused: ' + problems.join(' '));
  err.name = KEY_ROOT_CHANGE_ERROR_NAME;
  return err;
}

/**
 * The refusal of a first recording while `auth.keyRootPrevious` is set: the
 * configuration says the data is under another root, so the root in effect is
 * not recorded.
 */
export const KEY_ROOT_PREVIOUS_BEFORE_RECORDING = 'key root: the platform has not recorded its key root yet, and ' +
  'auth.keyRootPrevious is set. Refusing to start: start once without auth.keyRootPrevious, with auth.keyRoot set to the ' +
  'root the data is under.';

type MismatchFacts = Pick<KeyRootStatus, 'previous' | 'changedFrom' | 'pinsFrom' | 'check'>;

function previousSentence (status: MismatchFacts | KeyRootPrevious | undefined): string {
  const s: Partial<MismatchFacts> = typeof status === 'string' || status == null ? { previous: status } : status;
  // First: a core under a root a finished change left, the last one or the one before the first of
  // several changes (its previous root may be the new one, recorded).
  if (s.check != null && (s.changedFrom === s.check || s.pinsFrom === s.check)) return ' ' + KEY_ROOT_CHANGED_FROM_THIS_ROOT;
  if (s.previous === 'recorded') return ' ' + KEY_ROOT_CHANGE_NOT_DECLARED;
  return '';
}

/** The operator message of a root that is not the platform's. */
export function keyRootMismatchMessage (source: KeyRootSource, previous?: KeyRootPrevious | MismatchFacts): string {
  return 'key root: the key root of this core is not the one this platform\'s data was written under. ' + mismatchReason(source) +
    previousSentence(previous) +
    ' Refusing to start: stored tokens, TOTP secrets, the erasure ledger and other keys derived from it would not match.';
}

/** The message of a command-line tool refused on a root that is not the platform's. */
export function keyRootToolMessage (tool: string, source: KeyRootSource, previous?: KeyRootPrevious | MismatchFacts): string {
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
  /** Only while a change of root is declared in the row. */
  change?: KeyRootChange;
  /** Only while a change is declared and this root is one of its two: the side this configuration runs under. */
  runsUnder?: 'from' | 'to';
  /** Only after a finished change (also while a later one is declared): the check value of the root the platform ran under before it. */
  changedFrom?: string;
  /** Only while a change is declared or after one: the check value of the root whose derived keys the pins hold. */
  pinsFrom?: string;
};

/** Read-only: how this configuration's root compares with the row (`strong`: read at the strongest consistency). */
export async function verifyKeyRoot (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, config: ConfigReader, options: { strong?: boolean } = {}): Promise<KeyRootStatus> {
  return (await verifyKeyRootRow(kv, config, options)).status;
}

/** `verifyKeyRoot`, with the row it read (null when there is none, or not one). */
async function verifyKeyRootRow (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, config: ConfigReader, options: { strong?: boolean }): Promise<{ status: KeyRootStatus; row: KeyRootCheckRow | null }> {
  const root = readKeyRoot(config);
  if (root == null) return { status: { state: 'no-root', source: null, check: null }, row: null };
  const check = keyRootCheck(root.ikm);
  const stored = await readCheckRow(kv, options.strong === true);
  if (stored == null) return { status: { state: 'absent', source: root.source, check }, row: null };
  const row = parseCheckRow(stored);
  if (row == null) return { status: { state: 'unreadable', source: root.source, check }, row: null };
  noteRecordedKeyRoots(row.checks);
  const status: KeyRootStatus = { state: row.checks.includes(check) ? 'match' : 'mismatch', source: root.source, check };
  const previous = readKeyRootPrevious(config);
  if (previous != null) status.previous = row.checks.includes(keyRootCheck(previous.ikm)) ? 'recorded' : 'not-recorded';
  const change = changeOf(row);
  if (change != null) {
    status.change = change;
    if (check === change.from) status.runsUnder = 'from';
    if (check === change.to) status.runsUnder = 'to';
  }
  const changed = changedOf(row);
  if (changed != null) status.changedFrom = changed.from;
  const pinsFrom = pinsFromOf(row);
  if (pinsFrom != null) status.pinsFrom = pinsFrom;
  return { status, row };
}

/**
 * Why this configuration cannot run while a change is declared (or after
 * one, for good, through later changes and their abort): the TOTP,
 * erasure-ledger and transfer-identity keys must be dedicated, and not
 * derived from a root this configuration holds other than the one the pinned
 * data was written under (`pinsFrom`). During a first change that is the new
 * root (either side of the change: S1, S2, or the way back); once the row
 * records a finished change, every root but the one before the first change,
 * on both sides of a later change. Empty when nothing is wrong, or when the
 * rule does not apply (no change and no history, or a core under the root
 * before the first change during that change). Names settings only.
 */
async function changePinRefusal (config: ConfigReader, status: KeyRootStatus): Promise<string[]> {
  if (status.state !== 'match' || status.check == null || status.pinsFrom == null) return [];
  const held: string[] = [];
  for (const read of [() => readKeyRoot(config)?.ikm, () => readKeyRootPrevious(config)?.ikm]) {
    const ikm = read();
    if (ikm != null && !held.includes(ikm)) held.push(ikm);
  }
  const forbidden = held.filter((ikm) => {
    const c = keyRootCheck(ikm);
    return c !== status.pinsFrom && (status.changedFrom != null || c === status.change?.to);
  });
  if (forbidden.length === 0) return [];
  // Loaded here: keyStatus.ts reaches the purpose modules (TOTP, identities, ledger).
  const { changePinProblems } = await import('./keyStatus.ts');
  const out = new Map<string, string>();
  const rootIkm = readKeyRoot(config)?.ikm;
  for (const ikm of forbidden) {
    for (const p of changePinProblems(config, ikm)) {
      if (out.has(p.setting)) continue;
      out.set(p.setting, p.problem === 'not-dedicated'
        ? p.setting + ' is not set (its data is under the key the previous root derives)'
        : ikm === rootIkm
          ? p.setting + ' is derived from auth.keyRoot (pinned after the change: its data is under the key the root before the change derives)'
          : p.setting + ' is derived from auth.keyRootPrevious, which is not the root its data was written under (an earlier ' +
            'change of root: its data is under the key of the pin file made before the first change)');
    }
  }
  return [...out.values()];
}

function pinRefusalMessage (who: string, problems: string[]): string {
  return who + ': a change of the key root is declared (or finished) and this configuration runs under the new root ' +
    '(or under the root of an earlier change), but ' +
    problems.join('; ') + '. Pin them from the previous root first (the pin file made before `change-root begin`, or ' +
    '`node bin/keys.js pin --from-previous-root --out <file>` with auth.keyRootPrevious set), copy the settings into this ' +
    'configuration, then try again.';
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
    const err = new Error(keyRootMismatchMessage(status.source ?? 'adminAccessKey', status));
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  const pins = await changePinRefusal(config, status);
  if (pins.length > 0) {
    const err = new Error(pinRefusalMessage('key root', pins) + ' Refusing to start: TOTP codes, transfer identities and erasure-ledger matches would fail.');
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  if (status.state === 'unreadable') warn(`[key-root] the platform store row ${KEY_ROOT_CHECK_ROW} is not readable: the key root of this core is not checked.`);
  if (status.state === 'no-root') warn('[key-root] no key root is set (auth.keyRoot, auth.adminAccessKey): not checked.');
  if (status.previous === 'not-recorded') warn('[key-root] ' + KEY_ROOT_PREVIOUS_NOT_RECORDED);
  if (status.change != null && status.runsUnder === 'from' && status.previous == null) log('[key-root] ' + KEY_ROOT_CHANGE_FROM_INFO);
  if (status.change != null && status.runsUnder === 'to' && status.previous == null) warn('[key-root] ' + KEY_ROOT_CHANGE_NO_PREVIOUS);
  if (status.state === 'match' && status.check != null) await writeProgressRow(opts, status.check, status.previous);
  // The keys of the stored envelopes (TOTP secrets): a key changed without its former value refuses the start.
  // Loaded here: envelopeKeys.ts reaches the purpose modules.
  const { envelopesAtBoot } = await import('./envelopeKeys.ts');
  await envelopesAtBoot({ kv, config, coreId, log, warn, now: opts.now, release: opts.release });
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
 * key). A configuration without `auth.keyRoot` (the root would be the admin
 * key) is refused too, as its start is (`KEY_ROOT_UNSET_PROBLEM`), before the
 * store is read. A missing row (no core of this release has started yet) lets
 * the tool run, with a note; a row that is not one is reported and lets it
 * run, as at a core start.
 */
export async function keyRootBeforeTool (opts: {
  kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>;
  config: ConfigReader;
  tool: string;
  warn?: (msg: string) => void;
  /** false: a configuration under the new root of a change runs without its pins (`bin/keys.js`, which makes them). */
  pinsRequired?: boolean;
  /** false: the keys of the stored envelopes are not compared with this core's row (`bin/keys.js`, which records them). */
  envelopes?: boolean;
  /** This core's id (default: `core.id` of the configuration). */
  coreId?: string | null;
}): Promise<KeyRootStatus> {
  const warn = opts.warn ?? ((msg: string) => process.stderr.write(msg + '\n'));
  if (readKeyRoot(opts.config)?.source === 'adminAccessKey') {
    const err = new Error(opts.tool + ': ' + KEY_ROOT_UNSET_PROBLEM + ' Refusing to run.');
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  if (opts.kv == null) throw new Error(opts.tool + ': the platform store is not initialised, the key root cannot be checked');
  const status = await verifyKeyRoot(opts.kv, opts.config, { strong: true });
  if (status.state === 'mismatch') {
    const err = new Error(keyRootToolMessage(opts.tool, status.source ?? 'adminAccessKey', status));
    err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
    throw err;
  }
  const pins = await changePinRefusal(opts.config, status);
  if (pins.length > 0) {
    if (opts.pinsRequired !== false) {
      const err = new Error(pinRefusalMessage(opts.tool, pins) + ' Refusing to run: TOTP secrets, transfer identities and the erasure ledger would be read under the wrong keys.');
      err.name = KEY_ROOT_MISMATCH_ERROR_NAME;
      throw err;
    }
    warn(pinRefusalMessage(opts.tool, pins));
  }
  if (status.previous === 'not-recorded') warn(`${opts.tool}: ${KEY_ROOT_PREVIOUS_NOT_RECORDED}`);
  if (status.change != null && status.runsUnder === 'to' && status.previous == null) warn(`${opts.tool}: ${KEY_ROOT_CHANGE_NO_PREVIOUS}`);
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
  if (opts.envelopes !== false) {
    const { envelopesBeforeTool } = await import('./envelopeKeys.ts');
    const coreId = opts.coreId !== undefined ? opts.coreId : (opts.config.get('core:id') as string | null | undefined) ?? null;
    await envelopesBeforeTool({ kv: opts.kv, config: opts.config, coreId: coreId === '' ? null : String(coreId ?? 'single'), tool: opts.tool, warn });
  }
  return status;
}

// ------------------------------------------------------------ a declared change of root

/**
 * Where a core runs, from its progress row: `from` / `to` (the two roots of a
 * declared change), `recorded` (the root the row records, no change
 * declared), `other` (a root the row does not record), `not-reported` (no
 * progress row: not started on this release, or a former core). `listed`:
 * the core is one of the platform's (its core-info row); a progress row of a
 * core that is not is shown, never counted.
 */
export type CoreProgress = {
  id: string;
  runsUnder: 'from' | 'to' | 'recorded' | 'other' | 'not-reported';
  release: string | null;
  at: number | null;
  listed: boolean;
};

export type KeyRootChangeState = {
  /** This configuration against the row. */
  status: KeyRootStatus;
  /** The declared change, or null. */
  change: KeyRootChange | null;
  /** After a finished change (also while a later one is declared), the former root's check value. */
  changedFrom: string | null;
  /** When that change was finished (ms), or null. */
  changedAt: number | null;
  cores: CoreProgress[];
};

type ChangeKv = KeyRootKv & Required<Pick<KeyRootKv, 'replacePlatformKvIfValue' | 'listPlatformKvEntries'>>;

async function progressRows (kv: Pick<KeyRootKv, 'listPlatformKvEntries'>): Promise<Map<string, KeyRootProgressRow>> {
  if (typeof kv.listPlatformKvEntries !== 'function') throw new Error('key root: this platform store cannot list the progress rows');
  const out = new Map<string, KeyRootProgressRow>();
  for (const { key, value } of await kv.listPlatformKvEntries(KEY_ROOT_PROGRESS_PREFIX)) {
    const row = parseProgressRow(value);
    if (row != null) out.set(key.slice(KEY_ROOT_PROGRESS_PREFIX.length), row);
  }
  return out;
}

function coresOf (coreIds: readonly string[], rows: Map<string, KeyRootProgressRow>, row: KeyRootCheckRow | null): CoreProgress[] {
  const change = changeOf(row);
  const listed = new Set(coreIds);
  const ids = [...new Set([...coreIds, ...rows.keys()])].sort();
  return ids.map((id) => {
    const p = rows.get(id);
    let runsUnder: CoreProgress['runsUnder'] = 'not-reported';
    if (p != null) {
      if (change != null) runsUnder = p.check === change.from ? 'from' : p.check === change.to ? 'to' : 'other';
      else runsUnder = row != null && row.checks.includes(p.check) ? 'recorded' : 'other';
    }
    return { id, runsUnder, release: p?.release ?? null, at: p?.at ?? null, listed: listed.has(id) };
  });
}

/**
 * Read-only: the row, the declared change and where each core runs
 * (`coreIds`: the cores of the platform, from their core-info rows; a single
 * core: its own id). For `bin/keys.js change-root status` and `status`.
 */
export async function keyRootChangeState (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow' | 'listPlatformKvEntries'>, config: ConfigReader, coreIds: readonly string[]): Promise<KeyRootChangeState> {
  const status = await verifyKeyRoot(kv, config, { strong: true });
  const row = parseCheckRow(await readCheckRow(kv, true));
  return {
    status,
    change: changeOf(row),
    changedFrom: changedOf(row)?.from ?? null,
    changedAt: changedOf(row)?.at ?? null,
    cores: coresOf(coreIds, await progressRows(kv), row)
  };
}

// ------------------------------------------------------------ transfer links mailed again

/**
 * The transfer-links rows, one per core: `key-root/links/<coreId>`, written by
 * that core's auto-deletion sweep at each pass while links are to be mailed
 * again (`transferLinksToRenew`): how many open transfers still wait for a
 * beneficiary mail with links under the link key in effect. A release without
 * them ignores them.
 */
export const KEY_ROOT_LINKS_PREFIX = KEY_ROOT_CHECK_PREFIX + 'links/';

/**
 * A transfer-links row: the transfers waiting at the end of the pass, those
 * mailed by it, whether this core can mail them (`renews`; false: `waiting`
 * counts every transfer holding a live link), `off` when the auto-deletion is
 * off there (no transfer runs), `dryRun` when it runs in a dry run (nothing
 * mailed), `unprocessed` accounts the pass did not get through, `mailOff`
 * transfers whose mail kind is switched off, the time of the pass (ms).
 * `released`: a change is finished and this core no longer holds
 * `auth.keyRootPrevious` (nothing to mail again there any more); `left`, and
 * `unprocessed`, carried from its last count then: the transfers still
 * waiting when it was removed (not mailed again; a link made under the
 * removed root no longer verifies, one made under the root in effect does).
 */
export type TransferLinksRow = {
  v: number;
  waiting: number;
  renewed: number;
  renews: boolean;
  off?: boolean;
  dryRun?: boolean;
  unprocessed?: number;
  mailOff?: number;
  released?: boolean;
  left?: number;
  at: number;
};

/** What a core's sweep reports in its transfer-links row (see `TransferLinksRow`). */
export type TransferLinksReport = Omit<TransferLinksRow, 'v'>;

/** The key of the transfer-links row of a core (`single` for a single core). */
export function transferLinksRowKey (coreId: string | null): string {
  return KEY_ROOT_LINKS_PREFIX + (coreId == null || coreId === '' ? 'single' : coreId);
}

/** A stored transfer-links row, or null when the value is not one. */
export function parseTransferLinksRow (value: unknown): TransferLinksRow | null {
  if (typeof value !== 'string') return null;
  let row: Record<string, unknown>;
  try { row = JSON.parse(value); } catch { return null; }
  if (row == null || typeof row !== 'object' || row.v !== ROW_VERSION || typeof row.waiting !== 'number' || typeof row.at !== 'number') return null;
  return row as unknown as TransferLinksRow;
}

/**
 * Whether the transfer links mailed under another link key are to be mailed
 * again on this core: a change of the key root is declared, or one is
 * finished while this configuration still holds `auth.keyRootPrevious` (links
 * made under the former root still verify, until it is removed), or a re-key
 * of the identities is under way (see `transferLinksRenewal`). Never while
 * this root is not the platform's.
 */
export async function transferLinksToRenew (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, config: ConfigReader): Promise<boolean> {
  return (await transferLinksRenewal(kv, config)).renewal === 'renew';
}

/**
 * `renewal`: `renew` as `transferLinksToRenew`, and also while this
 * configuration holds `account.autoDeletion.transfer.identitySecretsKeyPrevious`
 * (a re-key of the identities moves the link key derived from them, whatever
 * the state of the root); `released` once a change is finished and this
 * configuration no longer holds `auth.keyRootPrevious` (this core has nothing
 * to mail again any more); `ended` on a platform that never changed its root,
 * with no re-key of the identities open (a row this core's sweep left during
 * an earlier re-key of the identities is released, see
 * `releaseTransferLinksRow`); else null. `changedAt`: when the last change was
 * finished (ms), or null.
 */
export async function transferLinksRenewal (kv: Pick<KeyRootKv, 'getPlatformKv' | 'getCoreRow'>, config: ConfigReader): Promise<{ renewal: 'renew' | 'released' | 'ended' | null; changedAt: number | null }> {
  const { status, row } = await verifyKeyRootRow(kv, config, {});
  const changedAt = changedOf(row)?.at ?? null;
  if (status.state !== 'match') return { renewal: null, changedAt };
  if (status.change != null || identityKeyPreviousSet(config)) return { renewal: 'renew', changedAt };
  if (status.changedFrom == null) return { renewal: 'ended', changedAt };
  return { renewal: readKeyRootPrevious(config) != null ? 'renew' : 'released', changedAt };
}

/** Whether this configuration holds the former identity key of a re-key (`bin/keys.js rekey-envelopes`). */
function identityKeyPreviousSet (config: ConfigReader): boolean {
  const previous = config.get('account:autoDeletion:transfer:identitySecretsKeyPrevious');
  return typeof previous === 'string' && previous.length > 0;
}

/** Writes this core's transfer-links row (plain write: one sweep per core writes it). */
export async function writeTransferLinksRow (kv: Pick<KeyRootKv, 'setPlatformKv'>, coreId: string | null, report: TransferLinksReport): Promise<void> {
  if (typeof kv.setPlatformKv !== 'function') return;
  const row: TransferLinksRow = {
    v: ROW_VERSION,
    waiting: report.waiting,
    renewed: report.renewed,
    renews: report.renews,
    ...(report.off === true ? { off: true } : {}),
    ...(report.dryRun === true ? { dryRun: true } : {}),
    ...((report.unprocessed ?? 0) > 0 ? { unprocessed: report.unprocessed } : {}),
    ...((report.mailOff ?? 0) > 0 ? { mailOff: report.mailOff } : {}),
    ...(report.released === true ? { released: true } : {}),
    ...((report.left ?? 0) > 0 ? { left: report.left } : {}),
    at: report.at
  };
  await kv.setPlatformKv(transferLinksRowKey(coreId), JSON.stringify(row));
}

/**
 * After a finished change (at `changedAt`, ms), on a core that no longer
 * holds `auth.keyRootPrevious`: writes its row as `released` unless it already
 * is since that change (a `released` row of an earlier change is written
 * again). What its last count still found waiting is carried (`left`,
 * `unprocessed`), never dropped. Returns the row written, or null (one write,
 * then a read per pass). `onlyAfterReport`: written only over a report of a
 * pass that mailed links again (the end of a re-key of the identities on a
 * platform that never changed its root: no row is added on a core that never
 * reported).
 */
export async function releaseTransferLinksRow (kv: Pick<KeyRootKv, 'getPlatformKv' | 'setPlatformKv'>, coreId: string | null, at: number, changedAt: number,
  opts: { onlyAfterReport?: boolean } = {}): Promise<TransferLinksRow | null> {
  if (typeof kv.setPlatformKv !== 'function') return null;
  const last = parseTransferLinksRow(await kv.getPlatformKv(transferLinksRowKey(coreId)));
  if (last?.released === true && last.at > changedAt) return null;
  if (opts.onlyAfterReport === true && (last == null || last.released === true)) return null;
  const counted = last != null && last.released !== true ? last : null;
  const report: TransferLinksReport = {
    waiting: 0,
    renewed: 0,
    renews: false,
    released: true,
    ...((counted?.waiting ?? 0) > 0 ? { left: counted!.waiting } : {}),
    ...((counted?.unprocessed ?? 0) > 0 ? { unprocessed: counted!.unprocessed } : {}),
    at
  };
  await writeTransferLinksRow(kv, coreId, report);
  return { v: ROW_VERSION, ...report };
}

/**
 * A core in `transferLinksState`: `report`, the report counted (made after
 * `since` and after the core's last start, from its progress row; a
 * `released` one whatever its start, when made after `releasedSince`), else
 * null with `missing`: `none` (no report since `since`), `before-start` (its
 * last report, `last`, predates its last start: no pass since) or
 * `before-change` (`last` is `released` from an earlier change: no report
 * since the last one). `listed`: one of the platform's cores.
 */
export type TransferLinksCore = {
  id: string;
  report: TransferLinksRow | null;
  missing?: 'none' | 'before-start' | 'before-change';
  last?: TransferLinksRow;
  startedAt: number | null;
  listed: boolean;
};

/**
 * `waiting` sums the reports counted; `complete` when every listed core has
 * one; `done` when, besides, none of them leaves a link depending on the
 * previous root (each is `released` with nothing left waiting, `off`, or a
 * real pass that mails links again, counted every account and found nothing
 * waiting); `released` when every listed core's report is `released`.
 */
export type TransferLinksState = { cores: TransferLinksCore[]; waiting: number; complete: boolean; done: boolean; released: boolean };

/** Whether a counted report leaves no link depending on the previous root. */
function reportDone (r: TransferLinksRow): boolean {
  if (r.released === true) return (r.left ?? 0) === 0 && (r.unprocessed ?? 0) === 0;
  if (r.off === true) return true;
  return r.renews === true && r.dryRun !== true && r.waiting === 0 && (r.unprocessed ?? 0) === 0 && (r.mailOff ?? 0) === 0;
}

/**
 * Per core (`coreIds`, and any core with a row), the report its sweep made
 * since `since` (ms; 0: any) and since its last start (a report from before
 * its last start is the count of another configuration, or of an earlier
 * change: shown as no pass since, never counted). A `released` row counts
 * whatever the core's start, only when made after `releasedSince` (ms: the
 * end of the last change; an older one is the release of an earlier change).
 * See `TransferLinksState`.
 */
export async function transferLinksState (kv: Pick<KeyRootKv, 'listPlatformKvEntries'>, coreIds: readonly string[], since: number, releasedSince: number = 0): Promise<TransferLinksState> {
  if (typeof kv.listPlatformKvEntries !== 'function') throw new Error('key root: this platform store cannot list the transfer-links rows');
  const rows = new Map<string, TransferLinksRow>();
  for (const { key, value } of await kv.listPlatformKvEntries(KEY_ROOT_LINKS_PREFIX)) {
    const row = parseTransferLinksRow(value);
    if (row != null && row.at >= since) rows.set(key.slice(KEY_ROOT_LINKS_PREFIX.length), row);
  }
  const starts = await progressRows(kv);
  const listed = new Set(coreIds);
  const ids = [...new Set([...coreIds, ...rows.keys()])].sort();
  const cores = ids.map((id): TransferLinksCore => {
    const row = rows.get(id);
    const startedAt = starts.get(id)?.at ?? null;
    const base = { id, startedAt, listed: listed.has(id) };
    if (row == null) return { ...base, report: null, missing: 'none' };
    if (row.released === true) {
      if (row.at <= releasedSince) return { ...base, report: null, missing: 'before-change', last: row };
    } else if (startedAt != null && row.at <= startedAt) {
      return { ...base, report: null, missing: 'before-start', last: row };
    }
    return { ...base, report: row };
  });
  const counted = cores.filter((c) => c.listed);
  const complete = counted.length > 0 && counted.every((c) => c.report != null);
  return {
    cores,
    waiting: cores.reduce((n, c) => n + (c.report?.waiting ?? 0), 0),
    complete,
    done: complete && counted.every((c) => reportDone(c.report!)),
    released: complete && counted.every((c) => c.report!.released === true)
  };
}

/** The listed cores (not ignored) whose progress row does not report `want` (`from`, `to`, `recorded`), as sentences. */
function coresNotUnder (cores: CoreProgress[], want: CoreProgress['runsUnder'], ignore: ReadonlySet<string>, label: string): string[] {
  const out: string[] = [];
  for (const c of cores) {
    if (!c.listed || ignore.has(c.id) || c.runsUnder === want) continue;
    out.push(c.runsUnder === 'not-reported'
      ? `core ${c.id} has not reported (no start of this release since: start it on this release, or pass --ignore-core ${c.id} for a core that is gone).`
      : `core ${c.id} does not run under ${label} (it reports ${c.runsUnder}).`);
  }
  return out;
}

function unknownIgnored (coreIds: readonly string[], ignore: ReadonlySet<string>): string[] {
  return [...ignore].filter((id) => !coreIds.includes(id)).map((id) => `--ignore-core ${id}: not a core of this platform.`);
}

/**
 * What a step wrote: the row, and whether reading it back confirmed it
 * (`readBack: false`: the compare-and-set was applied, the read after it
 * failed or returned another row; `readBackProblem` says which, no value).
 */
export type WrittenRow = { row: KeyRootCheckRow; readBack: boolean; readBackProblem?: string };

/**
 * Writes `next` over the raw row `expected` (compare-and-set), then reads it
 * back at the strongest consistency. A lost compare-and-set is a refusal
 * (nothing written); once written, a failed read back is answered, never
 * thrown, so the caller still records the step.
 */
async function replaceRow (kv: ChangeKv, expected: string, next: KeyRootCheckRow): Promise<WrittenRow> {
  const text = JSON.stringify(next);
  if (!await kv.replacePlatformKvIfValue(KEY_ROOT_CHECK_ROW, expected, text)) {
    throw changeError(['the row moved meanwhile (another change step, or another core): run `node bin/keys.js change-root status` and repeat.']);
  }
  try {
    const back = parseCheckRow(await readCheckRow(kv, true));
    if (back != null && JSON.stringify(back.checks) === JSON.stringify(next.checks)) return { row: back, readBack: true };
    return { row: next, readBack: false, readBackProblem: back == null ? 'the platform store returned no readable row' : 'the platform store returned another row' };
  } catch (err) {
    return { row: next, readBack: false, readBackProblem: 'the read failed (' + ((err as Error)?.message ?? String(err)) + ')' };
  }
}

function requireChangeKv (kv: KeyRootKv): ChangeKv {
  if (typeof kv.replacePlatformKvIfValue !== 'function' || typeof kv.listPlatformKvEntries !== 'function') {
    throw new Error('key root: this platform store cannot hold a declared change (no compare-and-set or listing)');
  }
  return kv as ChangeKv;
}

/**
 * `change-root begin`: declares a change from the root the platform records
 * (`auth.keyRootPrevious` of this configuration) to `auth.keyRoot`. Refused,
 * nothing written, unless: the row records exactly the previous root and no
 * change; `auth.keyRoot` is set, passes the rules of a production secret and
 * differs from the admin key; the TOTP, erasure-ledger and transfer-identity
 * keys are dedicated here and not derived from the new root; every core of
 * `coreIds` (but `ignoreCores`) reports the previous root on this release.
 * Writes `{ v: 1, checks: [from, to], ..., change }`, keeping the history of
 * an earlier change (`changed`). No value in a message.
 */
export async function declareKeyRootChange (opts: {
  kv: KeyRootKv;
  config: ConfigReader;
  coreIds: readonly string[];
  ignoreCores?: readonly string[];
  coreId: string | null;
  now?: number;
}): Promise<WrittenRow & { change: KeyRootChange; cores: CoreProgress[] }> {
  const kv = requireChangeKv(opts.kv);
  const { config } = opts;
  const problems: string[] = [];
  const previous = readKeyRootPrevious(config);
  const root = readKeyRoot(config);
  if (previous == null) problems.push('auth.keyRootPrevious is not set: set it to the root this platform runs under, and auth.keyRoot to the new root.');
  if (root == null || root.source !== 'keyRoot') problems.push('auth.keyRoot is not set: set it to the new root.');
  const described = describeKeyRoot(config, { production: true });
  problems.push(...described.problems);
  if (root != null && root.source === 'keyRoot' && root.ikm === config.get('auth:adminAccessKey')) {
    problems.push('auth.keyRoot equals auth.adminAccessKey: the new root must be a value of its own.');
  }
  if (problems.length > 0) throw changeError(problems);
  const from = keyRootCheck((previous as { ikm: string }).ikm);
  const to = keyRootCheck((root as { ikm: string }).ikm);

  const raw = await readCheckRow(kv, true);
  if (raw == null) throw changeError(['the platform has not recorded its key root yet: start a core of this release first.']);
  const row = parseCheckRow(raw);
  if (row == null) throw changeError([`the platform store row ${KEY_ROOT_CHECK_ROW} is not readable by this release.`]);
  const declared = changeOf(row);
  if (declared != null || row.change != null) throw changeError(['a change of the key root is already declared: finish or abort it first (`node bin/keys.js change-root status`).']);
  if (!row.checks.includes(from)) problems.push('auth.keyRootPrevious is not the root this platform records.');
  else if (row.checks.length !== 1) problems.push('the row records more than one root: run `node bin/keys.js change-root status`.');
  if (row.checks.includes(to)) problems.push('auth.keyRoot is already a root this platform records.');

  const { changePinProblems } = await import('./keyStatus.ts');
  const { ENVELOPE_PURPOSES } = await import('./envelopeKeys.ts');
  const ownKeySettings: string[] = Object.values(ENVELOPE_PURPOSES).map((s) => s.setting);
  for (const p of changePinProblems(config, (root as { ikm: string }).ikm)) {
    // A purpose is ready when pinned, or when it holds a key of its own (its stored envelopes moved there first).
    const ownKey = ownKeySettings.includes(p.setting)
      ? ', or move its stored data to a key of its own first (`node bin/keys.js rekey-envelopes`, see "Moving the TOTP secrets and transfer identities to keys of their own")'
      : '';
    problems.push(p.problem === 'not-dedicated'
      ? `${p.setting} is not set: pin it first (\`node bin/keys.js pin\` with the current configuration, before the change)${ownKey}, on every core.`
      : `${p.setting} is derived from the new root: it must hold the key the previous root derives (\`node bin/keys.js pin --from-previous-root\`).`);
  }
  // After an earlier change, the pinned data is under the root before the first change, not under the previous root.
  const pinsFrom = pinsFromOf(row);
  if (pinsFrom != null && keyRootCheck((previous as { ikm: string }).ikm) !== pinsFrom) {
    for (const p of changePinProblems(config, (previous as { ikm: string }).ikm)) {
      if (p.problem === 'pinned-from-new-root') {
        problems.push(`${p.setting} is derived from auth.keyRootPrevious, which is not the root its data was written under (an earlier change of root): it must hold the key of the pin file made before the first change.`);
      }
    }
  }

  const ignore = new Set(opts.ignoreCores ?? []);
  problems.push(...unknownIgnored(opts.coreIds, ignore));
  const cores = coresOf(opts.coreIds, await progressRows(kv), row);
  // The row records exactly the previous root here: `recorded` is that root.
  problems.push(...coresNotUnder(cores, 'recorded', ignore, 'the root the platform records'));
  if (problems.length > 0) throw changeError(problems);

  const now = opts.now ?? Date.now();
  const change: KeyRootChange = { from, to, startedAt: now, by: opts.coreId };
  const changed = changedOf(row);
  const next: KeyRootCheckRow = { v: ROW_VERSION, checks: [from, to], writtenAt: now, coreId: opts.coreId, change, ...(changed != null ? { changed } : {}) };
  return { ...await replaceRow(kv, raw, next), change, cores };
}

/**
 * What the platform rows still hold under the other root of the change
 * (`rekeyPlatformSecretRows` run as a dry run from it): rows that would be
 * sealed again, rows that open under neither root, the telemetry headers row.
 */
export type PlatformRowsLeft = {
  resealable: number;
  unopened: string[];
  telemetry: 'resealed' | 'current' | 'unopened' | 'none' | 'not-tried' | 'failed';
  failed?: number;
};

/**
 * `change-root finish` (`keep: 'to'`) and `abort` (`keep: 'from'`): writes
 * the row back to the one root kept. Refused, nothing written, unless: a
 * change is declared; this configuration runs under the root kept; every
 * core of `coreIds` reports it (`ignoreCores` passes named cores, only with
 * `force`); `platformRows` (the dry run from the other root) leaves nothing:
 * no row under the other root, none that opens under neither, the telemetry
 * headers current or none. `finish` keeps one line of history (`changed`,
 * with the root before the first change as `origin` when it differs);
 * `abort` keeps the history the row had. `abort` with `force` and without
 * the new root's value (`auth.keyRootPrevious` unset or another root): the
 * platform rows are not checked (they cannot be: `rowsChecked: false`), and
 * only while no core at all reports the new root.
 */
export async function settleKeyRootChange (opts: {
  kv: KeyRootKv;
  config: ConfigReader;
  keep: 'to' | 'from';
  coreIds: readonly string[];
  ignoreCores?: readonly string[];
  force?: boolean;
  /** null: not computed (no other root in this configuration to run it from). */
  platformRows: PlatformRowsLeft | null;
  coreId: string | null;
  now?: number;
}): Promise<WrittenRow & { change: KeyRootChange; cores: CoreProgress[]; rowsChecked: boolean }> {
  const kv = requireChangeKv(opts.kv);
  const raw = await readCheckRow(kv, true);
  const row = parseCheckRow(raw);
  const change = changeOf(row);
  if (raw == null || row == null || change == null) throw changeError(['no change of the key root is declared.']);
  const keepLabel = opts.keep === 'to' ? 'the new root' : 'the previous root';
  const otherLabel = opts.keep === 'to' ? 'the previous root' : 'the new root';
  const problems: string[] = [];
  const root = readKeyRoot(opts.config);
  if (root == null || keyRootCheck(root.ikm) !== change[opts.keep]) {
    problems.push(`this configuration does not run under ${keepLabel}: run it with the configuration of a core that does` +
      (opts.keep === 'from' ? ' (auth.keyRoot the previous root, auth.keyRootPrevious the new one).' : '.'));
  }
  const otherRoot = opts.keep === 'to' ? change.from : change.to;
  const previous = readKeyRootPrevious(opts.config);
  const holdsOther = previous != null && keyRootCheck(previous.ikm) === otherRoot;
  // An abort when the new root's value is lost: forced, the platform rows unchecked.
  const blind = !holdsOther && opts.keep === 'from' && opts.force === true;
  if (!holdsOther && !blind) {
    problems.push(`auth.keyRootPrevious is not ${otherLabel} here: the platform rows under it cannot be checked` +
      (opts.keep === 'from' ? ' (when the new root\'s value is lost and no core runs under it: --force).' : '.'));
  }
  const ignore = new Set(opts.ignoreCores ?? []);
  if (ignore.size > 0 && opts.force !== true) problems.push('--ignore-core needs --force here (a core left out keeps running under the other root, and is refused at its next start).');
  problems.push(...unknownIgnored(opts.coreIds, ignore));
  const cores = coresOf(opts.coreIds, await progressRows(kv), row);
  problems.push(...coresNotUnder(cores, opts.keep, opts.force === true ? ignore : new Set(), keepLabel));
  if (blind) {
    // Every progress row counts here, ignored and former cores included.
    const underNew = cores.filter((c) => c.runsUnder === 'to').map((c) => c.id);
    if (underNew.length > 0) {
      problems.push(`an abort without the new root's value (auth.keyRootPrevious) is refused while a core reports the new root (${underNew.join(', ')}): set auth.keyRootPrevious to the new root, or switch those cores back first.`);
    }
  }
  // Blind: not checked (rows sealed under the lost root open nowhere, and `secrets status` lists them).
  const left = blind ? undefined : opts.platformRows;
  if (left === null) {
    if (problems.length === 0) problems.push('the platform rows were not checked.');
  } else if (left !== undefined) {
    if (left.resealable > 0) problems.push(`${left.resealable} platform secret row(s) are still sealed under ${otherLabel}: run \`node bin/platform-config.js secrets rekey --from-key-root-previous\` (a dry run first).`);
    if (left.unopened.length > 0) problems.push(`${left.unopened.length} platform secret row(s) open under neither root (${left.unopened.join(', ')}): set them again, or remove them.`);
    if (left.telemetry === 'resealed') problems.push(`the stored telemetry headers are still sealed under ${otherLabel}: \`secrets rekey\` seals them again.`);
    if (left.telemetry === 'unopened') problems.push('the stored telemetry headers open under neither root: set them again (`node bin/observability.js set-header`), or clear them.');
    if (left.telemetry === 'not-tried' || left.telemetry === 'failed' || (left.failed ?? 0) > 0) problems.push('the check of the platform rows did not complete: run it again.');
  }
  if (problems.length > 0) throw changeError(problems);

  const now = opts.now ?? Date.now();
  const earlier = changedOf(row);
  let next: KeyRootCheckRow;
  if (opts.keep === 'to') {
    const origin = earlier?.origin ?? earlier?.from ?? change.from;
    next = { v: ROW_VERSION, checks: [change.to], writtenAt: now, coreId: opts.coreId, changed: { from: change.from, at: now, ...(origin !== change.from ? { origin } : {}) } };
  } else {
    next = { v: ROW_VERSION, checks: [change.from], writtenAt: now, coreId: opts.coreId, ...(earlier != null ? { changed: earlier } : {}) };
  }
  return { ...await replaceRow(kv, raw, next), change, cores, rowsChecked: !blind };
}
