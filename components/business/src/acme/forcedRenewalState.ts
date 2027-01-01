/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * The state of the last (or current) FORCED certificate renewal, kept in one
 * row of the platform store so that every core can tell it
 * (`GET /system/admin/certs`, field `renewal`). Written by the certRenewer
 * core's master (`forceRenewJob.ts`): at the start, then at the end with its
 * outcome, or `interrupted` at a shutdown. The scheduled renewals do not
 * write it.
 *
 * A row still `running` after `STALE_AFTER_MS` reads as `running: false`,
 * `ok: false`, `endedAt: null`, error `stale`: NO END WAS WRITTEN within 20
 * minutes (the core went away without its shutdown hook, the issuance is
 * stuck, or it is only slow). It is not a final state: the row still turns
 * into the outcome if the issuance ends later. A client shows it as
 * "unknown, see the certRenewer core's log", keeps the certificate dates as
 * the truth, and may keep polling.
 *
 * The read checks the row as it would a foreign one: a row that is not a
 * state (wrong types, `running` without `startedAt`) reads as null; `error`
 * is bounded again, `core` is kept only when it is 1 to 64 printable ASCII
 * characters (else null). Other combinations (`running: true` with an `ok`)
 * pass through: the master never writes them.
 */

/** The platform store key of the row. */
const FORCED_RENEWAL_ROW = 'acme-forced-renewal';
/** A forced renewal running longer than this is taken as stuck (refused joins, a stale row). */
const STALE_AFTER_MS = 20 * 60 * 1000;
/** The longest `error` kept. */
const MAX_ERROR_LENGTH = 200;
/** The longest first line the replacements run on (they are not linear on a long run without spaces). */
const MAX_SCANNED_LENGTH = 2000;
/** A `core` kept by the read: 1 to 64 printable ASCII characters. */
const CORE_PATTERN = /^[\x20-\x7E]{1,64}$/;
const INTERRUPTED = 'interrupted';
const STALE = 'stale';

export type ForcedRenewalState = {
  running: boolean;
  startedAt: number | null;
  endedAt: number | null;
  ok: boolean | null;
  error: string | null;
  core: string | null;
};

type KvStore = {
  getPlatformKv: (key: string) => Promise<string | null>;
  setPlatformKv: (key: string, value: string) => Promise<void>;
};

/**
 * A short, printable form of an error for the row: its first line only (no
 * stack), cut to MAX_SCANNED_LENGTH before any replacement, each URL reduced
 * to its host (an ACME error can name the account or order URL), each
 * absolute path to `<path>/` and its last part (a file of `tlsDir` names the
 * OS user's home on a host install), e-mail addresses and long tokens
 * (nonces, key authorizations) removed, ASCII only, at most MAX_ERROR_LENGTH
 * characters. A URL written without its scheme is left as it is.
 */
function boundedError (err: unknown): string {
  let msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  msg = String(msg).split(/\r?\n/)[0].slice(0, MAX_SCANNED_LENGTH);
  msg = msg.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (url) => {
    try { return '<' + new URL(url).host + '>'; } catch { return '<url>'; }
  });
  msg = msg.replace(/(^|[\s'"(=,:])\/(?:[^\s'"()<>,/]+\/)+([^\s'"()<>,/]+)/g, '$1<path>/$2');
  msg = msg.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '<email>');
  msg = msg.replace(/[A-Za-z0-9_\-+/=]{32,}/g, '<redacted>');
  msg = msg.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
  if (msg.length > MAX_ERROR_LENGTH) msg = msg.slice(0, MAX_ERROR_LENGTH - 3) + '...';
  return msg === '' ? 'unknown error' : msg;
}

const isNumberOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));

/** `core` as kept: 1 to 64 printable ASCII characters, else null. */
const boundedCore = (core: unknown): string | null => typeof core === 'string' && CORE_PATTERN.test(core) ? core : null;

/** The row's state, or null when it is not one (absent, unreadable JSON, wrong field types, running without a start). */
function parse (raw: string | null): ForcedRenewalState | null {
  if (raw == null) return null;
  let v: Record<string, unknown>;
  try { v = JSON.parse(raw); } catch { return null; }
  if (v == null || typeof v !== 'object') return null;
  if (typeof v.running !== 'boolean' || !isNumberOrNull(v.startedAt) || !isNumberOrNull(v.endedAt)) return null;
  if (v.running && v.startedAt == null) return null;
  if (!(v.ok === null || typeof v.ok === 'boolean')) return null;
  if (!(v.error === null || typeof v.error === 'string')) return null;
  if (!(v.core === null || typeof v.core === 'string')) return null;
  return {
    running: v.running,
    startedAt: v.startedAt as number | null,
    endedAt: v.endedAt as number | null,
    ok: v.ok as boolean | null,
    error: v.error == null ? null : boundedError(v.error),
    core: boundedCore(v.core)
  };
}

/** The state as read: a row running past `staleAfterMs` reads `ok: false`, error `stale` (no end written yet; see the file header). */
function view (state: ForcedRenewalState, now: number, staleAfterMs = STALE_AFTER_MS): ForcedRenewalState {
  if (state.running && state.startedAt != null && now - state.startedAt > staleAfterMs) {
    return { ...state, running: false, endedAt: null, ok: false, error: STALE };
  }
  return state;
}

/** The forced renewal state every core answers, or null when no forced renewal ever ran. */
async function readForcedRenewal (db: Partial<KvStore>, { now = Date.now(), staleAfterMs = STALE_AFTER_MS }: { now?: number; staleAfterMs?: number } = {}): Promise<ForcedRenewalState | null> {
  if (typeof db.getPlatformKv !== 'function') return null;
  const state = parse(await db.getPlatformKv(FORCED_RENEWAL_ROW));
  return state == null ? null : view(state, now, staleAfterMs);
}

async function writeForcedRenewal (db: Partial<KvStore>, state: ForcedRenewalState): Promise<void> {
  if (typeof db.setPlatformKv !== 'function') throw new Error('the platform store cannot write the forced renewal state');
  const row: ForcedRenewalState = { ...state, error: state.error == null ? null : boundedError(state.error), core: boundedCore(state.core) };
  await db.setPlatformKv(FORCED_RENEWAL_ROW, JSON.stringify(row));
}

export { FORCED_RENEWAL_ROW, STALE_AFTER_MS, MAX_ERROR_LENGTH, MAX_SCANNED_LENGTH, INTERRUPTED, STALE, boundedError, parse, view, readForcedRenewal, writeForcedRenewal };
