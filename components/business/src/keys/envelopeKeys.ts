/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The stored envelopes of a purpose moved to a new key without loss
 * (`bin/keys.js rekey-envelopes`): the TOTP secrets and the account-transfer
 * identities.
 *
 * A purpose has its key in effect (its dedicated setting, else the key the
 * root derives) and, while a re-key moves its rows, the former key in a
 * `...Previous` setting (YAML only, platform-wide). Reads try the key in
 * effect, then the previous one; every write uses the key in effect. The
 * envelope format does not change: which key a row is under is told by trial
 * decryption (AES-256-GCM authenticates, a wrong key never returns garbage).
 *
 * Each core records, in its row `key-root/envelopes/<coreId>` of the platform
 * store, the check value of each purpose's key in effect at its last start
 * and the state of its re-key. A core start refuses a key that changed
 * without its former value in `...Previous`, and the removal of `...Previous`
 * before the re-key of that core is recorded done (`envelopeStartRule`). The
 * row is written by the core start and by `bin/keys.js rekey-envelopes` only.
 *
 * Nothing here returns or prints a key: only check values (16 hex characters
 * of a MAC under a key derived from the key, which identify it without giving
 * it).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { decrypt, deriveKey, KEY_BYTES } from '../acme/AtRestEncryption.ts';
import { readKeyRoot, deriveFromRoot } from './keyRoot.ts';
import type { KeyRootSource } from './keyRoot.ts';
import { TOTP_KEY_PURPOSE, TOTP_KEY_SETTING, TOTP_KEY_PREVIOUS_SETTING } from '../mfa/totpKeys.ts';
import { IDENTITY_KEY_PURPOSE, IDENTITY_KEY_SETTING, IDENTITY_KEY_PREVIOUS_SETTING } from '../autoDeletion/state.ts';

type ConfigReader = { get: (key: string) => unknown };

/** Label of the check value of an envelope key (see `envelopeKeyCheck`). */
export const ENVELOPE_KEY_CHECK_PURPOSE = 'envelope-key-check-v1';
const CHECK_HEX_LENGTH = 16;
const ROW_VERSION = 1;

/** The purposes whose stored envelopes `bin/keys.js rekey-envelopes` moves. */
export const ENVELOPE_PURPOSES = {
  totp: { title: 'TOTP secrets', setting: TOTP_KEY_SETTING, previousSetting: TOTP_KEY_PREVIOUS_SETTING, label: TOTP_KEY_PURPOSE },
  'transfer-identity': {
    title: 'account-transfer identities',
    setting: IDENTITY_KEY_SETTING,
    previousSetting: IDENTITY_KEY_PREVIOUS_SETTING,
    label: IDENTITY_KEY_PURPOSE
  }
} as const;
export type EnvelopePurposeId = keyof typeof ENVELOPE_PURPOSES;
export const ENVELOPE_PURPOSE_IDS = Object.keys(ENVELOPE_PURPOSES) as EnvelopePurposeId[];

/**
 * 16 hex characters identifying an envelope key without revealing it: the
 * first characters of HMAC-SHA256(HKDF(key, 'envelope-key-check-v1'), 'check').
 */
export function envelopeKeyCheck (key: Buffer): string {
  return createHmac('sha256', deriveKey(key, ENVELOPE_KEY_CHECK_PURPOSE)).update('check').digest('hex').slice(0, CHECK_HEX_LENGTH);
}

/**
 * Opens `envelope` with the first of `keys` that opens it (null entries are
 * skipped): the clear value and the index of that key. Throws the error of
 * the last key tried when none opens it (or when no key is given).
 */
export function openWithKeys (envelope: string, keys: ReadonlyArray<Buffer | null | undefined>, context: string = ''): { clear: Buffer; index: number } {
  let last: unknown = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key == null) continue;
    try {
      return { clear: decrypt(envelope, key, context), index: i };
    } catch (err) {
      last = err;
    }
  }
  throw last ?? new Error('AtRestEncryption.decrypt: no key to open the envelope with');
}

function dotted (config: ConfigReader, setting: string): unknown {
  return config.get(setting.replace(/\./g, ':'));
}

function keyOfSetting (value: unknown, setting: string): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== KEY_BYTES) throw new Error(`${setting} must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
  return buf;
}

export type EnvelopeKeys = {
  /** The key in effect (every write), null when there is none (no dedicated key and no root). */
  current: Buffer | null;
  /** Where it comes from: its dedicated setting, or the root it is derived from. */
  source: 'dedicated' | KeyRootSource | null;
  /** The previous key (`...Previous`), null when not set. */
  previous: Buffer | null;
};

/** The keys of a purpose in this configuration. Throws on a setting that is not a 32-byte base64 key. */
export function envelopeKeysOf (config: ConfigReader, id: EnvelopePurposeId): EnvelopeKeys {
  const spec = ENVELOPE_PURPOSES[id];
  const previous = keyOfSetting(dotted(config, spec.previousSetting), spec.previousSetting);
  const dedicated = keyOfSetting(dotted(config, spec.setting), spec.setting);
  if (dedicated != null) return { current: dedicated, source: 'dedicated', previous };
  const root = readKeyRoot(config);
  if (root == null) return { current: null, source: null, previous };
  return { current: deriveFromRoot(root.ikm, spec.label), source: root.source, previous };
}

/**
 * The problems of the `...Previous` settings (the start refuses them): set
 * while the purpose has no dedicated key (the key in effect would be derived
 * from the root: a re-key needs a target of its own), equal to the key in
 * effect, not the base64 of 32 bytes. Names settings only.
 */
export function envelopeKeyProblems (config: ConfigReader): Array<{ setting: string; message: string }> {
  const problems: Array<{ setting: string; message: string }> = [];
  for (const id of ENVELOPE_PURPOSE_IDS) {
    const { setting, previousSetting } = ENVELOPE_PURPOSES[id];
    const add = (message: string) => problems.push({ setting: previousSetting, message });
    const previous = dotted(config, previousSetting);
    if (previous == null || previous === '') continue;
    if (typeof previous !== 'string') {
      add(`${previousSetting} must be the base64 of ${KEY_BYTES} bytes.`);
      continue;
    }
    const prevBytes = Buffer.from(previous, 'base64');
    if (prevBytes.length !== KEY_BYTES) {
      add(`${previousSetting} must be the base64 of ${KEY_BYTES} bytes (got ${prevBytes.length} bytes).`);
      continue;
    }
    const current = dotted(config, setting);
    if (typeof current !== 'string' || current.length === 0) {
      add(`${previousSetting} is set while ${setting} is not: a re-key moves the rows to a key of their own ` +
        '(`node bin/keys.js rekey-envelopes prepare` writes both). Set ' + setting + ', or remove ' + previousSetting + '.');
      continue;
    }
    const curBytes = Buffer.from(current, 'base64');
    if (curBytes.length === prevBytes.length && timingSafeEqual(curBytes, prevBytes)) {
      add(`${previousSetting} must differ from ${setting}.`);
    }
  }
  return problems;
}

// ------------------------------------------------------------ the per-core row

/** The rows, one per core: `key-root/envelopes/<coreId>`. */
export const ENVELOPES_ROW_PREFIX = 'key-root/envelopes/';

/** The key of the row of a core (`single` for a single core). */
export function envelopesRowKey (coreId: string | null): string {
  return ENVELOPES_ROW_PREFIX + (coreId == null || coreId === '' ? 'single' : coreId);
}

/**
 * A re-key of a purpose on a core: the check values of the keys it goes from
 * and to, when it was opened, the counts of the last run (`resealed`,
 * `current`, `left` under the former key, `unopened` under neither), when it
 * was recorded done, and how it was closed otherwise (`acceptedUnopened`:
 * rows under neither key accepted; `lossAccepted`: closed by `forget`, the
 * rows not opening under the key in effect then; `notRead`: accounts
 * `forget` could not read, recorded all the same).
 */
export type EnvelopeRekey = {
  from: string;
  to: string;
  startedAt: number;
  resealed?: number;
  current?: number;
  left?: number;
  unopened?: number;
  runAt?: number;
  doneAt?: number;
  acceptedUnopened?: number;
  lossAccepted?: number;
  notRead?: number;
};

/** A purpose in the row: the check value of its key in effect at the core's last start, and its re-key. */
export type EnvelopePurposeEntry = { key: string; rekey?: EnvelopeRekey };

export type EnvelopesRow = { v: number; at: number; release: string | null; purposes: Partial<Record<EnvelopePurposeId, EnvelopePurposeEntry>> };

/** A stored row, or null when the value is not one (or of another version). */
export function parseEnvelopesRow (value: unknown): EnvelopesRow | null {
  if (typeof value !== 'string') return null;
  let row: Record<string, unknown>;
  try { row = JSON.parse(value); } catch { return null; }
  if (row == null || typeof row !== 'object' || row.v !== ROW_VERSION) return null;
  if (row.purposes == null || typeof row.purposes !== 'object' || Array.isArray(row.purposes)) return null;
  for (const entry of Object.values(row.purposes as Record<string, unknown>)) {
    if (entry == null || typeof entry !== 'object' || typeof (entry as EnvelopePurposeEntry).key !== 'string') return null;
  }
  return row as unknown as EnvelopesRow;
}

/** Whether a purpose's re-key is open (started under the key in effect, not done). */
export function openRekeyOf (entry: EnvelopePurposeEntry | null | undefined): EnvelopeRekey | null {
  const r = entry?.rekey;
  if (entry == null || r == null || typeof r !== 'object' || typeof r.from !== 'string' || typeof r.to !== 'string') return null;
  if (r.doneAt != null || r.to !== entry.key) return null;
  return r;
}

export type StartVerdict = {
  /** The entry to record (unchanged when nothing changes; null: nothing to record). */
  entry: EnvelopePurposeEntry | null;
  changed: boolean;
  /** The refusal of the start, when it refuses. */
  refuse?: string;
  warn?: string;
  /** A re-key was opened by this start. */
  opened?: boolean;
};

/**
 * The start rule of one purpose: `entry` as recorded for this core (null:
 * none), `cur` the check value of the key in effect, `prev` the one of
 * `...Previous` (null: not set).
 *
 * - no entry: record the key in effect; with a previous key set, open a
 *   re-key from it (the rows of this core may be under it);
 * - the key in effect is the one recorded: pass; while its re-key is open,
 *   only with the previous key set to the one the re-key started from;
 * - the key changed: pass and open a re-key when the previous key is the
 *   recorded one (while a re-key is open, only back to the key it started
 *   from), else refuse (the stored rows would not open).
 */
export function envelopeStartRule (id: EnvelopePurposeId, entry: EnvelopePurposeEntry | null | undefined, cur: string | null, prev: string | null, now: number): StartVerdict {
  const { title, previousSetting } = ENVELOPE_PURPOSES[id];
  const keep: StartVerdict = { entry: entry ?? null, changed: false };
  if (cur == null) return keep;
  if (entry == null) {
    if (prev != null && prev !== cur) {
      return { entry: { key: cur, rekey: { from: prev, to: cur, startedAt: now } }, changed: true, opened: true };
    }
    return { entry: { key: cur }, changed: true };
  }
  const open = openRekeyOf(entry);
  const notDone = (why: string): StartVerdict => {
    const left = typeof open?.left === 'number' ? ` (${open.left} after the last run of \`node bin/keys.js rekey-envelopes run\`)` : '';
    return {
      ...keep,
      refuse: `the re-key of the ${title} of this core is not recorded done, and ${why}: rows of this core may still be ` +
        `under the former key${left} and would not open. Put the former key back in ${previousSetting}, with the key ` +
        'it moves to in effect, and run `node bin/keys.js rekey-envelopes run`, or accept the loss with ' +
        `\`node bin/keys.js rekey-envelopes forget --purpose ${id} --yes\`.`
    };
  };
  if (entry.key === cur) {
    if (open != null) {
      if (prev === open.from) return keep;
      return notDone(`${previousSetting} ` + (prev == null ? 'is not set' : 'is not the key it started from'));
    }
    if (prev == null) return keep;
    const done = entry.rekey?.doneAt != null && entry.rekey.from === prev;
    return {
      ...keep,
      warn: done
        ? `the re-key of the ${title} of this core is recorded done: remove ${previousSetting} once \`node bin/keys.js rekey-envelopes status\` shows every core done.`
        : `${previousSetting} is set and no re-key of the ${title} is recorded under it on this core: remove it, or it was set by mistake.`
    };
  }
  if (prev != null && prev === entry.key) {
    // While a re-key is open, only the way back (its former key in effect
    // again): another key would drop the open re-key and the rows still under
    // its former key.
    if (open != null && cur !== open.from) {
      return notDone(`the key in effect is neither the key it moves to nor the one it started from (${previousSetting} holds the key it moves to)`);
    }
    return { entry: { key: cur, rekey: { from: entry.key, to: cur, startedAt: now } }, changed: true, opened: true };
  }
  return {
    ...keep,
    refuse: `the key of the ${title} changed and its former value is not in ${previousSetting}: the stored rows of this core ` +
      `would not open. Put the former key in ${previousSetting} (then run \`node bin/keys.js rekey-envelopes run\`), or ` +
      `accept the loss with \`node bin/keys.js rekey-envelopes forget --purpose ${id} --yes\`.`
  };
}

/** The counts of a `rekey-envelopes run` on a purpose (its walk, then its verifying pass). */
export type RekeyRunCounts = { resealed: number; current: number; left: number; unopened: number; done: boolean };

/**
 * The entry `rekey-envelopes run` records, from the entry read again just
 * before the write (`entry`): null, nothing recorded, unless it is still the
 * re-key the run walked (the key in effect `to`, the re-key from `from` to
 * `to`); the core may have restarted with other keys meanwhile, or the row
 * may be gone. Pure.
 */
export function rekeyRunEntry (entry: EnvelopePurposeEntry | null | undefined, from: string, to: string,
  counts: RekeyRunCounts, now: number): EnvelopePurposeEntry | null {
  const r = entry?.rekey;
  if (entry == null || entry.key !== to || r == null || r.to !== to || r.from !== from) return null;
  const { resealed, current, left, unopened, done } = counts;
  const rekey: EnvelopeRekey = { ...r, resealed, current, left, unopened, runAt: now };
  delete rekey.doneAt;
  delete rekey.acceptedUnopened;
  if (done) rekey.doneAt = now;
  if (done && unopened > 0) rekey.acceptedUnopened = unopened;
  return { ...entry, rekey };
}

/**
 * The key `rekey-envelopes forget` records the loss from: the former key of
 * the open re-key, else the recorded key when it is not the key in effect
 * (`cur`); null when there is nothing to forget. Pure.
 */
export function forgetFromOf (entry: EnvelopePurposeEntry | null | undefined, cur: string): string | null {
  const open = openRekeyOf(entry);
  if (open != null) return open.from;
  return entry != null && entry.key !== cur ? entry.key : null;
}

/**
 * The entry `rekey-envelopes forget` records: the key in effect `cur` with the
 * re-key from `from` done, the loss accepted (`lost` rows, `notRead` accounts
 * that could not be read). Null, nothing recorded, when the entry read again
 * just before the write (`entry`) is not the one the command counted on
 * (`asRead`). Pure.
 */
export function forgetEntry (entry: EnvelopePurposeEntry | null | undefined,
  asRead: EnvelopePurposeEntry | null | undefined, cur: string, from: string,
  counts: { lost: number; notRead: number }, now: number): EnvelopePurposeEntry | null {
  if (JSON.stringify(entry ?? null) !== JSON.stringify(asRead ?? null)) return null;
  const open = openRekeyOf(asRead);
  return {
    key: cur,
    rekey: {
      from,
      to: cur,
      startedAt: open?.startedAt ?? now,
      ...(open?.runAt != null ? { runAt: open.runAt } : {}),
      doneAt: now,
      lossAccepted: counts.lost,
      ...(counts.notRead > 0 ? { notRead: counts.notRead } : {})
    }
  };
}

/** The check values of the keys of every purpose in this configuration (null: no key). */
export function envelopeChecksOf (config: ConfigReader): Record<EnvelopePurposeId, { cur: string | null; prev: string | null }> {
  const out = {} as Record<EnvelopePurposeId, { cur: string | null; prev: string | null }>;
  for (const id of ENVELOPE_PURPOSE_IDS) {
    const keys = envelopeKeysOf(config, id);
    out[id] = { cur: keys.current == null ? null : envelopeKeyCheck(keys.current), prev: keys.previous == null ? null : envelopeKeyCheck(keys.previous) };
  }
  return out;
}

/** The platform store primitives of the row. */
export type EnvelopesKv = {
  getPlatformKv (key: string): Promise<string | null>;
  setPlatformKvIfAbsent? (key: string, value: string): Promise<boolean>;
  replacePlatformKvIfValue? (key: string, expected: string, next: string | null): Promise<boolean>;
  listPlatformKvEntries? (prefix: string): Promise<Array<{ key: string; value: string }>>;
};

/** The name of the error of a start or a tool refused by the rule. */
export const ENVELOPE_KEY_ERROR_NAME = 'KeyRootMismatchError';

/**
 * Writes `next` over the row as read (`raw`, null: absent) with an
 * insert-if-absent or a compare-and-set. Returns false when the row moved
 * meanwhile (nothing written).
 */
export async function writeEnvelopesRow (kv: EnvelopesKv, coreId: string | null, raw: string | null, next: EnvelopesRow): Promise<boolean> {
  const key = envelopesRowKey(coreId);
  const text = JSON.stringify(next);
  if (raw == null) {
    if (typeof kv.setPlatformKvIfAbsent !== 'function') throw new Error('this platform store cannot write the row ' + key);
    return await kv.setPlatformKvIfAbsent(key, text);
  }
  if (typeof kv.replacePlatformKvIfValue !== 'function') throw new Error('this platform store cannot write the row ' + key);
  return await kv.replacePlatformKvIfValue(key, raw, text);
}

/**
 * The rule at a core start, after the key-root check: per purpose, refuses
 * (throws, `name === 'KeyRootMismatchError'`) as `envelopeStartRule` says,
 * then records the keys in effect and any re-key opened. A failure to read
 * or write the row is a warning, never a refusal; a row this release does
 * not read is left alone.
 */
export async function envelopesAtBoot (opts: {
  kv: EnvelopesKv;
  config: ConfigReader;
  coreId: string | null;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  now?: number;
  release?: string | null;
}): Promise<void> {
  const { kv, config, coreId, log, warn } = opts;
  if (typeof kv.setPlatformKvIfAbsent !== 'function' || typeof kv.replacePlatformKvIfValue !== 'function') return;
  const key = envelopesRowKey(coreId);
  const checks = envelopeChecksOf(config);
  const now = opts.now ?? Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string | null;
    try {
      raw = await kv.getPlatformKv(key);
    } catch (err) {
      warn(`[key-root] the row ${key} could not be read (${(err as Error).message}): the keys of the stored envelopes are not checked.`);
      return;
    }
    const row = raw == null ? null : parseEnvelopesRow(raw);
    if (raw != null && row == null) {
      warn(`[key-root] the row ${key} is not readable by this release (written by a later one, or damaged): the keys of the stored envelopes are not checked.`);
      return;
    }
    const purposes: EnvelopesRow['purposes'] = { ...(row?.purposes ?? {}) };
    const refusals: string[] = [];
    const warnings: string[] = [];
    const opened: EnvelopePurposeId[] = [];
    let changed = false;
    for (const id of ENVELOPE_PURPOSE_IDS) {
      const v = envelopeStartRule(id, purposes[id], checks[id].cur, checks[id].prev, now);
      if (v.refuse != null) refusals.push(v.refuse);
      if (v.warn != null) warnings.push(v.warn);
      if (v.opened === true) opened.push(id);
      if (v.changed && v.entry != null) {
        purposes[id] = v.entry;
        changed = true;
      }
    }
    if (refusals.length > 0) {
      const err = new Error('key root: ' + refusals.join(' ') + ' Refusing to start.');
      err.name = ENVELOPE_KEY_ERROR_NAME;
      throw err;
    }
    for (const w of warnings) warn('[key-root] ' + w);
    if (!changed) return;
    const next: EnvelopesRow = { v: ROW_VERSION, at: now, release: opts.release ?? row?.release ?? null, purposes };
    try {
      if (await writeEnvelopesRow(kv, coreId, raw, next)) {
        for (const id of opened) {
          log(`[key-root] a re-key of the ${ENVELOPE_PURPOSES[id].title} is open on this core: they are read under ` +
            `${ENVELOPE_PURPOSES[id].previousSetting} too and written under the key in effect; run \`node bin/keys.js rekey-envelopes run\`.`);
        }
        return;
      }
    } catch (err) {
      warn(`[key-root] the row ${key} could not be written (${(err as Error).message}): the keys of the stored envelopes are still checked.`);
      return;
    }
  }
  warn(`[key-root] the row ${key} moved twice while this core started: not written this time.`);
}

/**
 * The same rule for a command-line tool, read-only: what a core start with
 * this configuration would refuse, as warnings (the tools do not open the
 * stored envelopes, except `bin/keys.js rekey-envelopes` and a restore, which
 * check the keys themselves). Never writes.
 */
export async function envelopesBeforeTool (opts: { kv: EnvelopesKv; config: ConfigReader; coreId: string | null; tool: string; warn: (msg: string) => void }): Promise<void> {
  let row: EnvelopesRow | null = null;
  try {
    row = parseEnvelopesRow(await opts.kv.getPlatformKv(envelopesRowKey(opts.coreId)));
  } catch {
    return;
  }
  if (row == null) return;
  let checks;
  try {
    checks = envelopeChecksOf(opts.config);
  } catch (err) {
    opts.warn(`${opts.tool}: ${(err as Error).message}`);
    return;
  }
  for (const id of ENVELOPE_PURPOSE_IDS) {
    const v = envelopeStartRule(id, row.purposes[id], checks[id].cur, checks[id].prev, Date.now());
    if (v.refuse != null) opts.warn(`${opts.tool}: a core start with this configuration is refused: ${v.refuse}`);
  }
}
