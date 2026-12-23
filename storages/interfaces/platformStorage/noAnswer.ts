/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/** The `name` of the error the rqlite engine throws for a statement it got no answer to. */
export const PLATFORM_NO_ANSWER_ERROR_NAME = 'RqliteNoAnswerError';

/**
 * True when `err`, or an error it wraps (`innerError`, `cause`), is a platform
 * statement that got no answer (no leader, leader unreachable, platform
 * database not reachable): not a "no row", not a defect; a retry later is
 * correct. Recognised by name, so callers need not import the engine.
 */
export function isPlatformNoAnswer (err: unknown): boolean {
  for (let e = err, depth = 0; e != null && depth < 5; depth++) {
    const x = e as { name?: unknown; innerError?: unknown; cause?: unknown };
    if (x.name === PLATFORM_NO_ANSWER_ERROR_NAME) return true;
    e = x.innerError ?? x.cause;
  }
  return false;
}

/** The network codes of a request that reached no server (refused, reset, unreachable, timed out). */
const CONNECTION_FAILURE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN']);

/**
 * True when `err` is a `fetch` that reached no server at all (no HTTP
 * answer): a refused, reset or unreachable connection. For a write its
 * outcome is unknown; only a caller to which that makes no difference (an
 * idempotent statement, a start that defers what failed) reads it as "the
 * store did not answer".
 */
export function isConnectionFailure (err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  const code = String((err as { cause?: { code?: unknown } }).cause?.code ?? '');
  return CONNECTION_FAILURE_CODES.has(code) || code.startsWith('UND_ERR_');
}

/** `isPlatformNoAnswer` or `isConnectionFailure`: the platform store gave no answer, for a caller that may treat both alike. */
export function isPlatformUnreachable (err: unknown): boolean {
  return isPlatformNoAnswer(err) || isConnectionFailure(err);
}
