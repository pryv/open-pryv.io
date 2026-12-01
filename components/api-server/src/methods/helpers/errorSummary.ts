/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What a log line keeps of an error whose message may quote a secret (a
 * request body with a password or a token, an endpoint URL with its token):
 * its name, its `code` and its cause's `code` (where `fetch` keeps the real
 * reason, e.g. `ECONNREFUSED`), never a message. A value that is not a short
 * identifier is left out.
 */
export type ErrorSummary = { name?: string; code?: string; causeCode?: string };

const IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function identifier (value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  return IDENTIFIER_RE.test(text) ? text : undefined;
}

export function errorSummary (err: unknown): ErrorSummary {
  if (err == null || typeof err !== 'object') return { name: typeof err };
  const e = err as { name?: unknown; code?: unknown; cause?: unknown };
  const summary: ErrorSummary = {};
  const name = identifier(e.name);
  if (name != null) summary.name = name;
  const code = identifier(e.code);
  if (code != null) summary.code = code;
  if (e.cause != null && typeof e.cause === 'object') {
    const causeCode = identifier((e.cause as { code?: unknown }).code);
    if (causeCode != null) summary.causeCode = causeCode;
  }
  return summary;
}

type WarnLogger = { warn: (...args: unknown[]) => void };

/** Logs a failed step: a fixed description and the error's summary. */
export function logErrorSummary (logger: WarnLogger, description: string, err: unknown): void {
  logger.warn(description, { error: errorSummary(err) });
}

/**
 * Wraps a call whose throw is answered without its detail: an unexpected
 * throw (not `isExpected`) is logged as `<description> failed` with the
 * error's summary, then rethrown.
 */
export function logThrown<A extends unknown[], R> (logger: WarnLogger, description: string, isExpected: (err: unknown) => boolean,
  call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async function loggedCall (...args: A): Promise<R> {
    try {
      return await call(...args);
    } catch (err) {
      if (!isExpected(err)) logErrorSummary(logger, description + ' failed', err);
      throw err;
    }
  };
}
