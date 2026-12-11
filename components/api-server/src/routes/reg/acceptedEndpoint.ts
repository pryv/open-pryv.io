/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Check of the `apiEndpoint` an auth page posts with an ACCEPTED decision.
 *
 * The poll serves that value to the app, which then talks to it: an endpoint
 * on a host the poster chose would aim the app (and the token it embeds) at
 * that host. The expected value is the platform's endpoint for the account,
 * built from the `service.api` template exactly as the core builds it
 * everywhere else (`https://{username}.domain/` or `https://host/{username}/`).
 * The token part (`https://token@...`, or a lone `?auth=` query) varies and
 * is not compared; nor is a trailing slash, nor the case of the host. Any
 * other query, and any fragment, is a mismatch: no endpoint form carries
 * them, and a client that splits the string on `@` would read a host there.
 *
 * The posted `username` builds the expected URL, so it must be a plain
 * account name first: a name carrying `.`, `/` or `#` would otherwise move
 * the expected host or path to wherever the poster likes.
 */

/** Why a posted endpoint is not the platform's endpoint of the account. Never a value. */
export type EndpointMismatch = 'username' | 'not-a-url' | 'protocol' | 'host' | 'path' | 'query';

/** `'enforce'` refuses a mismatching endpoint (400); `'log'` stores it as posted and logs a warning. */
export type CheckApiEndpointMode = 'enforce' | 'log';

/** A plain account name: letters, digits and hyphens, starting with a letter or digit. Wider than
 * the registration rule (case, length) so that no existing name is refused, and narrow enough that
 * it cannot leave its place in a host label or a path segment. */
const PLAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The mode a configured value selects: only `'enforce'` enforces. */
export function checkApiEndpointModeOf (value: unknown): CheckApiEndpointMode {
  return value === 'enforce' ? 'enforce' : 'log';
}

function trimSlash (pathname: string): string {
  return pathname.replace(/\/+$/, '').toLowerCase();
}

/**
 * Nothing, or exactly one `auth` parameter (the legacy token form) whose raw
 * value is token-shaped: no `@ / ? # : \ % &`, so a client that splits the
 * string by hand cannot read another host out of it.
 */
const TOKEN_QUERY_RE = /^\?auth=[^@/?#:\\%&]*$/;
function isTokenQueryOnly (url: URL): boolean {
  if (url.search === '' || url.search === '?') return true;
  return TOKEN_QUERY_RE.test(url.search);
}

/**
 * Null when `posted` addresses the platform's endpoint of `username` (or when
 * no check can be made: no `service.api` template holding `{username}`),
 * else the reason class.
 */
export function apiEndpointMismatch (posted: unknown, username: unknown, apiFormat: unknown): EndpointMismatch | null {
  if (typeof apiFormat !== 'string' || !apiFormat.includes('{username}')) return null;
  if (typeof username !== 'string' || !PLAIN_NAME_RE.test(username)) return 'username';
  let expected: URL;
  try {
    // A function replacer: `$&` and friends in the name stay literal.
    expected = new URL(apiFormat.replace('{username}', () => username));
  } catch {
    // The template holds {username} but does not build a URL with this name:
    // nothing can match it.
    return 'not-a-url';
  }
  if (typeof posted !== 'string') return 'not-a-url';
  let url: URL;
  try {
    url = new URL(posted);
  } catch {
    return 'not-a-url';
  }
  if (url.protocol !== expected.protocol) return 'protocol';
  if (url.host !== expected.host) return 'host';
  if (trimSlash(url.pathname) !== trimSlash(expected.pathname)) return 'path';
  if (url.hash !== '' || posted.includes('#') || !isTokenQueryOnly(url)) return 'query';
  return null;
}
