/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Sessions interface: contract for the global sessions storage.
 * Callback-based API.
 *
 * Use {@link validateSessions} to verify class-based instances.
 */

import type { Callback } from '../_shared/types.ts';
import type { SessionData } from '../_shared/domain.ts';

/** Migration document delivered by exportAll (and accepted, with variants,
 *  by importAll). `_id`-keyed and Date-typed, the legacy shape kept for
 *  cross-engine migration compatibility. */
export type SessionExportDoc = { _id: string; data: SessionData; expires: Date };
export type SessionImportDoc = { _id?: string; id?: string; data: SessionData | string; expires: Date | number | string };

export interface Sessions {
  get (id: string, callback: Callback<SessionData | null>): void;
  /** Id of the live session whose data holds every criterion, or null. No
   *  criteria, or a criterion valued `undefined` or `null`, match no session
   *  (see {@link matchableCriteria}); a criterion that is not a string or a
   *  finite number, or a key that is not plain, is an error (see
   *  {@link criteriaProblem}). */
  getMatching (data: SessionData, callback: Callback<string | null>): void;
  generate (data: SessionData, options: Record<string, unknown> | null, callback: Callback<string>): void;
  // touch/destroy/clearAll/expireNow/remove payloads are engine-specific
  // write results (PG query result vs SQLite run result); callers ignore
  // them, so they stay `unknown` by design.
  touch (id: string, callback: Callback<unknown>): void;
  destroy (id: string, callback: Callback<unknown>): void;
  clearAll (callback: Callback<unknown>): void;
  expireNow (id: string, callback: Callback<unknown>): void;
  remove (query: Record<string, unknown>, callback: Callback<unknown>): void;
  /** Delete the sessions whose data matches `query` (non-empty), except `exceptId`. */
  removeAllExcept (query: Record<string, unknown>, exceptId: string, callback: Callback<unknown>): void;

  // Migration methods
  exportAll (callback: Callback<SessionExportDoc[]>): void;
  importAll (data: SessionImportDoc[], callback: Callback<unknown>): void;
}

/**
 * Whether `getMatching` criteria can match a session: at least one key, and
 * no key valued `undefined` or `null`. An `undefined` criterion is refused
 * rather than dropped: dropping it would widen the match to the sessions of
 * another app (or, all keys dropped, of any account). A `null` criterion is
 * refused too, so that both engines answer alike: PostgreSQL containment
 * would match a stored `null`, SQLite's `= NULL` matches nothing.
 */
function matchableCriteria (data: Record<string, unknown> | null | undefined): boolean {
  if (data == null) return false;
  const keys = Object.keys(data);
  return keys.length > 0 && keys.every((k) => data[k] != null);
}

/**
 * Why `getMatching` criteria are refused (an error to the caller), or null.
 * One rule on both engines: a criterion is a string or a finite number under
 * a plain key (letters, digits, `_`). A boolean, an object or an array is
 * refused: PostgreSQL containment would match it, SQLite's comparison
 * cannot bind it. (`undefined` and `null` are not refused: they match no
 * session, see {@link matchableCriteria}.)
 */
function criteriaProblem (data: Record<string, unknown> | null | undefined): string | null {
  if (data == null) return null;
  for (const [key, value] of Object.entries(data)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) return `Sessions.getMatching: criterion key ${JSON.stringify(key)} is not a plain key (letters, digits, _)`;
    if (value == null || typeof value === 'string') continue;
    if (typeof value === 'number' && Number.isFinite(value)) continue;
    return `Sessions.getMatching: criterion ${JSON.stringify(key)} must be a string or a finite number, not ${Array.isArray(value) ? 'an array' : typeof value}`;
  }
  return null;
}

/**
 * The `expires` of an import document in milliseconds: a Date, milliseconds,
 * or a string (all digits: milliseconds, else a date string such as ISO 8601,
 * the form a Date takes once written as JSON). Throws on a value that reads
 * as no date.
 */
function importedSessionExpiry (expires: Date | number | string): number {
  const ms = (typeof expires === 'string' && /^\d+$/.test(expires))
    ? Number(expires)
    : new Date(expires).getTime();
  if (!Number.isFinite(ms)) throw new Error(`Invalid session expires: ${String(expires)}`);
  return ms;
}

const REQUIRED_METHODS: string[] = [
  'get',
  'getMatching',
  'generate',
  'touch',
  'destroy',
  'clearAll',
  'expireNow',
  'remove',
  'removeAllExcept',
  // Migration methods
  'exportAll',
  'importAll'
];

function validateSessions (instance: unknown): Sessions {
  const inst = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof inst[method] !== 'function') {
      throw new Error(`Sessions implementation missing method: ${method}`);
    }
  }
  return inst as unknown as Sessions;
}

export { validateSessions, matchableCriteria, criteriaProblem, importedSessionExpiry, REQUIRED_METHODS };
