/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Which core URLs can be sent to: the one check every answer naming another
 * core's URL (redirects, wrong-core answers, calls to the account's core)
 * goes through, so none of them sends a client, or this core, back here.
 */

/** The slice of the platform the check needs (`Platform` has it). */
export type CoreUrlPlatform = {
  coreId: string;
  coreIdToUrl: (coreId: string) => string;
  /** This core's configured `core.url`, the platform's fallback for a core it has no url for. */
  coreUrl?: string | null;
};

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * Is `url` something we can actually send a request to? `coreIdToUrl` answers
 * '' for an invalid id and `"null/"` when it has neither a cached row, a dns
 * domain, nor a configured core url: neither must reach `fetch` or a client.
 */
export function isUsableCoreUrl (url: unknown): url is string {
  return normalizedHttpUrl(url) != null;
}

/**
 * `url` reduced to what names the server and path it points to: the scheme,
 * the host lowercased, the port (the scheme's default when none is given) and
 * the path without its final slashes. Null when `url` is not an http(s) URL.
 * Two spellings of one address (case, `:443`, a final `/`) give one string.
 */
export function normalizedHttpUrl (url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const defaultPort = DEFAULT_PORTS[parsed.protocol];
  if (defaultPort == null || parsed.hostname === '') return null;
  return parsed.protocol + '//' + parsed.hostname + ':' + (parsed.port || defaultPort) + parsed.pathname.replace(/\/+$/, '');
}

/**
 * The base URL of the core `coreId`, or null when the platform has no usable
 * address for it: `coreIdToUrl` answers '' for an invalid id, `"null/"`
 * without any url, and THIS core's own url for another core whose url it does
 * not know (no url row, no `dns.domain`), which would send the request back
 * here. This core's own url is its url row, or its configured `core.url`,
 * compared whatever their spelling.
 */
export function usableCoreUrlOf (platform: CoreUrlPlatform, coreId: string): string | null {
  const url = platform.coreIdToUrl(coreId);
  if (coreId === platform.coreId) return isUsableCoreUrl(url) ? url : null;
  return usableOtherCoreUrl(platform, url);
}

/**
 * `url`, given as the url of ANOTHER core, or null when it cannot be sent to:
 * not an http(s) URL, or this core's own url (its url row or its configured
 * `core.url`, whatever the spelling), which would send the request back here.
 * For a caller that holds the url only, not the core id.
 */
export function usableOtherCoreUrl (platform: CoreUrlPlatform, url: unknown): string | null {
  const normalized = normalizedHttpUrl(url);
  if (normalized == null) return null;
  const own = [platform.coreIdToUrl(platform.coreId), platform.coreUrl].map(normalizedHttpUrl);
  if (own.includes(normalized)) return null;
  return url as string;
}
