/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import net from 'node:net';
import { validateHeaderValue } from 'node:http';
import { isStoreScope } from '@pryv/boiler';
import { describeHostedSites, hostedSitesInputFromConfig, DISTRIBUTION_NAMES } from '../hostedSites.ts';
import type { CrossCheckCandidate } from './schema.ts';
import { describeAdapterRoutes, adapterRoutesInputFromConfig, withoutUnservedRoutes, pathProblem } from '../adapterRoutes.ts';

/**
 * The rows of the platform store that hold hosted sites (`hostedSites`) and
 * adapter routes (`adapterRoutes`): what a row may say, what it may not, and
 * the checks the boot of each area runs, as the platform configuration's
 * `valueCheck`, `localCheck` and `crossCheck`.
 *
 * A row is an object that merges with the files' value (no `replaces`): a
 * core keeps the sites and routes of its files. A `hostedSites` row only
 * adds sites (a core whose files define one of its names does not apply
 * it); an `adapterRoutes` row gives the paths of routes whose upstream the
 * files give.
 *
 * - A hosted site of a row proxies to a public https host: never `static`
 *   (a folder of one core's disk), never an IP address, a one-label name or
 *   a name of a private or reserved domain; the API workers fetch it through
 *   the guarded lookup of the event types source (`types.ts` `guardedLookup`:
 *   an address that resolves to a private, loopback or link-local address is
 *   refused when the socket connects). A row sets fewer headers than the
 *   files (`ROW_SITE_HEADERS`: policies that narrow what a page may do, and
 *   the cache), lets only `'self'`, `'none'` or an https origin frame a site,
 *   and cannot turn its Strict-Transport-Security off (`hsts`: `auto` or
 *   `always`). A row site named like a site of a core's files (static or
 *   proxy): the cross-check keeps the row off that core; that site is
 *   changed in the files.
 * - An adapter route of a row holds its names and paths only: the upstream,
 *   an address of each core's own network, and the limits stay in each
 *   core's files. A route the row names without an upstream in a core's
 *   files is not served there (`adapterRoutes.ts` `withoutUnservedRoutes`);
 *   a row none of whose routes has one is not applied there.
 */

/** A DNS label, as the hosted sites and the adapter routes name themselves. */
const NAME_PATTERN = '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
const CONTROL = '\\u0000-\\u001f\\u007f';

/** Most sites a row holds, most routes, most paths of a route. */
export const MAX_ROW_SITES = 20;
export const MAX_ROW_ROUTES = 50;
const MAX_ROUTE_PATHS = 10;

/**
 * The response headers a row may set on a site: policies a browser enforces
 * on top of the site's own (a Content-Security-Policy is sent as one more
 * policy, so it narrows, never widens), the cache, and the robots' directive.
 * Not the headers that would turn a protection of the site off (HSTS,
 * `x-content-type-options`, `referrer-policy`), open it to other origins
 * (`access-control-*`) or change what the answer is (`content-type`,
 * `location`, `link`): those stay a line of the files.
 */
export const ROW_SITE_HEADERS: readonly string[] = Object.freeze([
  'cache-control',
  'content-security-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'x-robots-tag'
]);

const HEADER_VALUE = Object.freeze({ type: 'string', minLength: 1, maxLength: 4096, pattern: '^[^' + CONTROL + ']+$' });

/**
 * A row site's frame ancestors: `'self'`, `'none'` (alone), or an https
 * origin (lower case, no path, no wildcard).
 */
const FRAME_ANCESTOR_VALUE = Object.freeze({
  type: 'string',
  maxLength: 270,
  pattern: "^('self'|'none'|https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?)$"
});

const ROW_SITE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['proxy'],
  properties: {
    // https, no credentials, query nor fragment (the request path and query are appended).
    proxy: { type: 'string', maxLength: 2048, pattern: '^https://[^\\s' + CONTROL + '"\'<>\\\\@/?#]+(/[^\\s' + CONTROL + '"\'<>\\\\?#]*)?$' },
    headers: {
      type: 'object',
      maxProperties: ROW_SITE_HEADERS.length,
      additionalProperties: false,
      properties: Object.fromEntries(ROW_SITE_HEADERS.map((name) => [name, HEADER_VALUE]))
    },
    frameAncestors: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: FRAME_ANCESTOR_VALUE },
    hsts: { enum: ['auto', 'always'] },
    forwardQuery: { type: 'boolean' }
  }
});

export const HOSTED_SITES_VALUE = Object.freeze({
  type: 'object',
  minProperties: 1,
  maxProperties: MAX_ROW_SITES,
  additionalProperties: false,
  patternProperties: { [NAME_PATTERN]: ROW_SITE }
});

const ROW_ROUTE = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['paths'],
  properties: {
    paths: {
      type: 'array',
      maxItems: MAX_ROUTE_PATHS,
      uniqueItems: true,
      items: { type: 'string', minLength: 2, maxLength: 300, pattern: '^/[^\\s' + CONTROL + '?#%]*/$' }
    }
  }
});

export const ADAPTER_ROUTES_VALUE = Object.freeze({
  type: 'object',
  minProperties: 1,
  maxProperties: MAX_ROW_ROUTES,
  additionalProperties: false,
  patternProperties: { [NAME_PATTERN]: ROW_ROUTE }
});

/** Domains whose names are not public hosts (RFC 6761, RFC 8375, and the usual private suffixes). */
const NOT_PUBLIC_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home.arpa', 'localdomain', 'corp', 'private', 'test', 'invalid', 'example', 'onion'];

/**
 * Why `hostname` is not the public host name a row may proxy to, or null:
 * an IP address, a name of one label (a host of a private network), or a
 * name under a private or reserved domain. The address it resolves to is
 * checked when the API workers connect (`guardedLookup`).
 */
export function publicHostProblem (hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host) !== 0) return `${host} is an IP address: name a public host`;
  if (!host.includes('.')) return `${host} is a name of one label (a host of a private network): name a public host`;
  const suffix = NOT_PUBLIC_SUFFIXES.find((s) => host === s || host.endsWith('.' + s));
  if (suffix != null) return `${host} is under .${suffix}, not a public domain: name a public host`;
  return null;
}

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * What the schema of a `hostedSites` row cannot say (null: nothing): a name
 * the distribution answers itself, an upstream that is not a public host, a
 * header value `res.setHeader` would refuse, `'none'` next to other frame
 * ancestors. Platform-wide: the checks of one core's values are the
 * cross-check's.
 */
export function hostedSitesRowProblem (value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  for (const [name, site] of Object.entries(value)) {
    const where = 'hostedSites.' + name;
    if (DISTRIBUTION_NAMES.includes(name)) return `${where}: "${name}" is answered by the distribution itself; pick another name`;
    if (!isPlainObject(site)) continue;
    let url: URL;
    try {
      url = new URL(String(site.proxy));
    } catch {
      return `${where}.proxy is not a URL`;
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      return `${where}.proxy must be an https URL without credentials, query or fragment`;
    }
    const host = publicHostProblem(url.hostname);
    if (host != null) return `${where}.proxy: ${host}`;
    for (const [header, headerValue] of Object.entries(isPlainObject(site.headers) ? site.headers : {})) {
      try {
        validateHeaderValue(header, headerValue as string);
      } catch {
        return `${where}.headers.${header}: the value must be a single-line string`;
      }
    }
    const ancestors = site.frameAncestors;
    if (Array.isArray(ancestors) && ancestors.includes("'none'") && ancestors.length > 1) {
      return `${where}.frameAncestors: "'none'" must be the only entry (browsers ignore it next to others, which would allow them)`;
    }
  }
  return null;
}

type ConfigReader = { get: (key: string) => unknown };
type LocalReader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/** The problem of a row site named like a site of this core's files. */
function filesSiteProblem (name: string): string {
  return `hostedSites.${name}: a site of this core's files (static or proxy): a row only adds sites, ` +
    'change this one in the files of the cores that hold it, or give the row\'s site another name';
}

/**
 * The boot checks of the hosted sites on a configuration (this core's
 * domain or dnsLess path, its core id, its static DNS entries, the loop
 * back to the platform), and, for a row being judged (`candidate`), a site
 * it names that this core's files define already (any kind: a row only
 * adds sites, it never changes one of the files): the cross-check of the
 * `hostedSites` row. A core whose files hold one of the row's names does
 * not apply the row. The checks that need the platform (a core id of
 * another core, an account holding the name) are the API's (409
 * `hosted-site-name-in-use`) and each core's boot (a row site that fails
 * them is not served there).
 */
export async function hostedSitesRowProblems (config: ConfigReader, candidate?: CrossCheckCandidate): Promise<string[]> {
  const problems = describeHostedSites(hostedSitesInputFromConfig(config)).problems;
  if (candidate != null && isPlainObject(candidate.value)) {
    for (const name of Object.keys(candidate.value)) {
      if (candidate.own('hostedSites:' + name) !== undefined) problems.push(filesSiteProblem(name));
    }
  }
  return problems;
}

/**
 * The site names this core's files define that a row of the store (or of
 * the boot cache) names too, in a boiler configuration (empty for a reader
 * without `getLocal` / `getScopeAndValue`): the boot checks refuse such a
 * configuration as the cross-check refuses the row, so a row of the boot
 * cache that names a site of the files is dropped before the core starts.
 */
export function rowNamedFilesSites (config: {
  getLocal?: (key: string) => unknown;
  getScopeAndValue?: (key: string) => { scope: string } | null;
}): string[] {
  const { getLocal, getScopeAndValue } = config;
  if (typeof getLocal !== 'function' || typeof getScopeAndValue !== 'function') return [];
  const local = getLocal.call(config, 'hostedSites');
  if (!isPlainObject(local)) return [];
  return Object.keys(local).filter((name) => {
    const found = getScopeAndValue.call(config, 'hostedSites:' + name);
    return found != null && isStoreScope(found.scope);
  });
}

/** The problems of `rowNamedFilesSites`, as the boot checks report them. */
export function rowNamedFilesSitesProblems (config: Parameters<typeof rowNamedFilesSites>[0]): Array<{ name: string; message: string }> {
  return rowNamedFilesSites(config).map((name) => ({ name, message: filesSiteProblem(name) }));
}

/**
 * What the schema of an `adapterRoutes` row cannot say (null: nothing): the
 * name `adapter`, a claimed path outside the route's own prefixes.
 */
export function adapterRoutesRowProblem (value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  for (const [name, route] of Object.entries(value)) {
    const where = 'adapterRoutes.' + name;
    if (name === 'adapter') return `${where}: "adapter" cannot be a route name`;
    if (!isPlainObject(route) || !Array.isArray(route.paths)) continue;
    for (const p of route.paths) {
      const problem = pathProblem(p, name);
      if (problem != null) return `${where}.paths: ${JSON.stringify(p)} ${problem}`;
    }
  }
  return null;
}

/**
 * Why an `adapterRoutes` row does not apply on this core, or null: none of
 * the routes it names has an upstream in this core's files. A row some of
 * whose routes have one applies; the others are not served here.
 */
export function adapterRoutesLocalCheck (config: LocalReader, value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const read = typeof config.getLocal === 'function' ? config.getLocal.bind(config) : config.get.bind(config);
  const names = Object.keys(value);
  const served = names.filter((name) => {
    const upstream = read('adapterRoutes:' + name + ':upstream');
    return typeof upstream === 'string' && upstream !== '';
  });
  if (names.length === 0 || served.length > 0) return null;
  return `no route the row names (${names.join(', ')}) has an upstream in this core's files (adapterRoutes.<name>.upstream): none is served here`;
}

/**
 * The boot checks of the adapter routes on a configuration (paths, upstream
 * loops, overlaps), the routes without an upstream left out (not served on
 * this core): the cross-check of the `adapterRoutes` row.
 */
export async function adapterRoutesRowProblems (config: ConfigReader): Promise<string[]> {
  const input = adapterRoutesInputFromConfig({ get: (key: string) => config.get(key) });
  return describeAdapterRoutes({ ...input, adapterRoutes: withoutUnservedRoutes(input.adapterRoutes).adapterRoutes }).problems;
}
