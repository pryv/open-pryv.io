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
 * The token part (`https://token@...`, or a legacy `?auth=` query) varies and
 * is not compared; nor is a trailing slash, nor the case of the host.
 */

/** Why a posted endpoint is not the platform's endpoint of the account. Never a value. */
export type EndpointMismatch = 'not-a-url' | 'protocol' | 'host' | 'path';

/** `'enforce'` refuses a mismatching endpoint (400); `'log'` stores it as posted and logs a warning. */
export type CheckApiEndpointMode = 'enforce' | 'log';

/** The mode a configured value selects: only `'enforce'` enforces. */
export function checkApiEndpointModeOf (value: unknown): CheckApiEndpointMode {
  return value === 'enforce' ? 'enforce' : 'log';
}

function trimSlash (pathname: string): string {
  return pathname.replace(/\/+$/, '').toLowerCase();
}

/**
 * Null when `posted` addresses the platform's endpoint of `username` (or when
 * no check can be made: no `service.api` template holding `{username}`),
 * else the reason class.
 */
export function apiEndpointMismatch (posted: unknown, username: string, apiFormat: unknown): EndpointMismatch | null {
  if (typeof apiFormat !== 'string' || !apiFormat.includes('{username}')) return null;
  let expected: URL;
  try {
    expected = new URL(apiFormat.replace('{username}', username));
  } catch {
    return null;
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
  return null;
}
