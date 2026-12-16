/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import path from 'node:path';
import { validateHeaderValue } from 'node:http';
import { isDeepStrictEqual } from 'node:util';

/** The same rule as `res.setHeader`, which throws on any other value. */
function isValidHeaderValue (name: string, value: string): boolean {
  try {
    validateHeaderValue(name, value);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Hosted sites: a reserved platform name that serves either a static folder
 * or a fixed upstream, instead of a user account.
 *
 *   hostedSites:
 *     account:
 *       static: /srv/sites/account
 *     docs:
 *       proxy: https://example.github.io/docs/
 *       headers:
 *         content-security-policy: "default-src 'self'"
 *       frameAncestors: ["'self'", "https://app.example.com"]
 *       hsts: always
 *
 * Every site answer forbids framing by default (`frame-ancestors 'none'` +
 * `X-Frame-Options: DENY`); `frameAncestors` lists the CSP source expressions
 * allowed to frame the site instead. `hsts` decides when the answers carry
 * Strict-Transport-Security: `auto` (default) when this core terminates TLS,
 * `always` (a proxy in front terminates TLS), `never`. `forwardQuery`
 * (proxy sites only, default true) set to false keeps the page's query string
 * (filters, sections of a single-page app) out of the upstream's request and
 * logs: the upstream then gets the path alone.
 *
 * The name set is platform-wide (every core refuses it as a username and the
 * embedded DNS answers it with the cores that advertise it); `static` paths
 * are per-core. This module is the single validator, shared by the boot-time
 * config validation, `bin/check-config.js`, the platform, the DNS server and
 * the request dispatcher. Pure: it reads the values it is given, never the
 * filesystem or the network.
 */

/** When a site sends Strict-Transport-Security; `auto` = only over a TLS socket of this core. */
type HstsMode = 'auto' | 'always' | 'never';
const HSTS_MODES: HstsMode[] = ['auto', 'always', 'never'];

/**
 * `frameAncestors` is set only when configured; unset means no framing at all.
 * `hsts` is set only when configured; unset means `auto`.
 */
type StaticSite = { name: string; kind: 'static'; root: string; headers: Record<string, string>; frameAncestors?: string[]; hsts?: HstsMode };
/** `forwardQuery` is set only when configured; unset means the query goes upstream. */
type ProxySite = { name: string; kind: 'proxy'; upstream: string; headers: Record<string, string>; frameAncestors?: string[]; hsts?: HstsMode; forwardQuery?: boolean };
type HostedSite = StaticSite | ProxySite;

type HostedSitesInput = {
  /** Raw `hostedSites` value. */
  hostedSites: unknown;
  /** `dns.domain` (null when unset). */
  domain: string | null | undefined;
  /** `dnsLess.isActive`. */
  dnsLessActive: boolean;
  /** `dnsLess.publicUrl`, used for the upstream loop check in dnsLess mode. */
  publicUrl?: string | null;
  /** `core.id`. */
  coreId?: string | null;
  /** Keys of `dns.staticEntries`. */
  staticEntryNames?: string[];
};

type HostedSitesReport = { sites: Map<string, HostedSite>; problems: string[]; warnings: string[] };

/** A DNS label: 1-63 chars, lowercase letters, digits and inner hyphens. */
const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const NAME_MAX = 63;

/** Names the distribution answers itself (see the DNS server). */
const DISTRIBUTION_NAMES = ['reg', 'access', 'mfa', 'lsc'];

/**
 * In dnsLess mode a site lives at `/<name>/` on the one public host, so its
 * name must not be the first segment of an API route served there.
 */
const DNSLESS_ROUTE_SEGMENTS = ['reg', 'system', 'www', 'auth', 'users', 'oauth2', 'service', 'apps', 'adapter'];

/** Operator headers that would break the response framing or set state. */
const FORBIDDEN_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'set-cookie', 'content-length', 'host'
]);
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
/** One CSP source expression: no whitespace, no directive (;) or policy (,) separator. */
const FRAME_SOURCE_RE = /^[^\s;,]+$/;
const FRAME_KEYWORDS = new Set(["'self'", "'none'"]);

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function hostOf (url: string | null | undefined): string | null {
  if (url == null || url === '') return null;
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

/**
 * Validate the `hostedSites` block. Never throws: returns the valid sites and
 * the list of problems (each naming its key path) and warnings.
 */
function describeHostedSites (input: HostedSitesInput): HostedSitesReport {
  const sites = new Map<string, HostedSite>();
  const problems: string[] = [];
  const warnings: string[] = [];
  const raw = input.hostedSites;
  if (raw == null) return { sites, problems, warnings };
  if (!isPlainObject(raw)) {
    problems.push('hostedSites must be a map of name -> { static | proxy }');
    return { sites, problems, warnings };
  }
  const names = Object.keys(raw);
  if (names.length === 0) return { sites, problems, warnings };

  const domain = (input.domain || '').toLowerCase() || null;
  if (!input.dnsLessActive && domain == null) {
    problems.push('hostedSites needs a hostname to answer on: set dns.domain (sites are served on <name>.<dns.domain>) or use dnsLess (sites are served under /<name>/)');
  }
  const coreId = input.coreId ? String(input.coreId).toLowerCase() : null;
  const staticEntryNames = new Set((input.staticEntryNames || []).map((n) => n.toLowerCase()));
  const loopHosts = new Set<string>();
  const publicHost = hostOf(input.publicUrl);
  if (input.dnsLessActive && publicHost != null) loopHosts.add(publicHost);

  for (const name of names) {
    const where = `hostedSites.${name}`;
    const siteProblems: string[] = [];
    if (name.length > NAME_MAX || !NAME_RE.test(name)) {
      siteProblems.push(`${where}: the name must be a DNS label (1-63 lowercase letters, digits or inner hyphens)`);
    } else {
      if (DISTRIBUTION_NAMES.includes(name)) {
        siteProblems.push(`${where}: "${name}" is answered by the distribution itself; pick another name`);
      }
      if (coreId != null && name === coreId) {
        siteProblems.push(`${where}: "${name}" is this core's id (core.id); pick another name`);
      }
      if (staticEntryNames.has(name)) {
        siteProblems.push(`${where}: "${name}" is also a dns.staticEntries key; remove one of the two`);
      }
      if (input.dnsLessActive && DNSLESS_ROUTE_SEGMENTS.includes(name)) {
        siteProblems.push(`${where}: in dnsLess mode the site is served under /${name}/, which is an API route; pick another name`);
      }
    }
    const entry = raw[name];
    if (!isPlainObject(entry)) {
      problems.push(...siteProblems, `${where} must be an object with either "static" or "proxy"`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!['static', 'proxy', 'headers', 'frameAncestors', 'hsts', 'forwardQuery'].includes(key)) {
        siteProblems.push(`${where}.${key}: unknown key (expected static, proxy, headers, frameAncestors, hsts or forwardQuery)`);
      }
    }
    const hasStatic = entry.static != null && entry.static !== '';
    const hasProxy = entry.proxy != null && entry.proxy !== '';
    if (hasStatic === hasProxy) {
      siteProblems.push(`${where}: set exactly one of "static" (a folder) or "proxy" (an upstream URL)`);
    }

    let forwardQuery: boolean | null = null;
    if (entry.forwardQuery != null) {
      if (typeof entry.forwardQuery !== 'boolean') {
        siteProblems.push(`${where}.forwardQuery must be true (the request's query string goes to the upstream, the default) or false (the path alone)`);
      } else if (!hasProxy) {
        siteProblems.push(`${where}.forwardQuery applies to a proxy site only`);
      } else {
        forwardQuery = entry.forwardQuery;
      }
    }

    const headers: Record<string, string> = {};
    if (entry.headers != null) {
      if (!isPlainObject(entry.headers)) {
        siteProblems.push(`${where}.headers must be a map of header name -> string value`);
      } else {
        for (const [hName, hValue] of Object.entries(entry.headers)) {
          const lower = hName.toLowerCase();
          if (!HEADER_NAME_RE.test(lower)) {
            siteProblems.push(`${where}.headers.${hName}: not a valid header name`);
          } else if (FORBIDDEN_HEADERS.has(lower)) {
            siteProblems.push(`${where}.headers.${hName}: this header cannot be set by configuration`);
          } else if (lower === 'x-frame-options') {
            siteProblems.push(`${where}.headers.${hName}: framing is set with ${where}.frameAncestors (browsers follow the CSP frame-ancestors it sends, not X-Frame-Options)`);
          } else if (typeof hValue !== 'string' || !isValidHeaderValue(lower, hValue)) {
            siteProblems.push(`${where}.headers.${hName}: the value must be a single-line string`);
          } else {
            headers[lower] = hValue;
          }
        }
      }
    }

    let frameAncestors: string[] | null = null;
    if (entry.frameAncestors != null) {
      const fa = entry.frameAncestors;
      if (!Array.isArray(fa) || fa.length === 0 || !fa.every((v) => typeof v === 'string' && FRAME_SOURCE_RE.test(v))) {
        siteProblems.push(`${where}.frameAncestors must be a non-empty list of CSP source expressions (e.g. "'self'", "https://app.example.com"), without spaces, ";" or ","`);
      } else {
        // CSP keywords are case-insensitive: keep them lower-cased.
        const list = fa.map((v) => (FRAME_KEYWORDS.has(v.toLowerCase()) ? v.toLowerCase() : v));
        const bare = list.filter((v) => ['self', 'none'].includes(v.toLowerCase()));
        if (bare.length > 0) {
          siteProblems.push(`${where}.frameAncestors: write ${bare.map((v) => `"'${v.toLowerCase()}'"`).join(', ')} with the single quotes (unquoted, browsers read a host name)`);
        } else if (list.includes("'none'") && list.length > 1) {
          siteProblems.push(`${where}.frameAncestors: "'none'" must be the only entry (browsers ignore it next to others, which would allow them)`);
        } else {
          frameAncestors = list;
        }
      }
    }

    let hsts: HstsMode | null = null;
    if (entry.hsts != null) {
      if (!HSTS_MODES.includes(entry.hsts as HstsMode)) {
        siteProblems.push(`${where}.hsts must be "auto" (Strict-Transport-Security only when this core terminates TLS, the default), "always" (a proxy in front terminates TLS) or "never"`);
      } else {
        hsts = entry.hsts as HstsMode;
      }
    }

    let site: HostedSite | null = null;
    if (hasStatic && !hasProxy) {
      if (typeof entry.static !== 'string' || !path.isAbsolute(entry.static)) {
        siteProblems.push(`${where}.static must be an absolute folder path`);
      } else {
        site = { name, kind: 'static', root: path.resolve(entry.static), headers };
      }
    } else if (hasProxy && !hasStatic) {
      let url: URL | null = null;
      try { url = new URL(String(entry.proxy)); } catch { url = null; }
      if (typeof entry.proxy !== 'string' || url == null || !['http:', 'https:'].includes(url.protocol)) {
        siteProblems.push(`${where}.proxy must be an absolute http(s) URL`);
      } else if (url.username !== '' || url.password !== '') {
        siteProblems.push(`${where}.proxy must not carry credentials`);
      } else if (url.search !== '' || url.hash !== '') {
        siteProblems.push(`${where}.proxy must not carry a query or a fragment (the request path and query are appended to it)`);
      } else {
        const host = url.hostname.toLowerCase();
        if ((domain != null && (host === domain || host.endsWith('.' + domain))) || loopHosts.has(host)) {
          siteProblems.push(`${where}.proxy points at this platform (${host}); the request would loop back here`);
        } else {
          if (!url.pathname.endsWith('/')) url.pathname += '/';
          if (url.protocol === 'http:') {
            warnings.push(`${where}.proxy uses http: the content travels in clear between this core and ${host}`);
          }
          site = { name, kind: 'proxy', upstream: url.toString(), headers };
        }
      }
    }
    if (siteProblems.length > 0) {
      problems.push(...siteProblems);
      continue;
    }
    if (site != null) {
      if (frameAncestors != null) site.frameAncestors = frameAncestors;
      if (hsts != null) site.hsts = hsts;
      if (forwardQuery != null && site.kind === 'proxy') site.forwardQuery = forwardQuery;
      sites.set(name, site);
    }
  }
  return { sites, problems, warnings };
}

type ConfigReader = { get: (key: string) => unknown };

/** Build the validator input from a boiler config. */
function hostedSitesInputFromConfig (config: ConfigReader): HostedSitesInput {
  const staticEntries = config.get('dns:staticEntries');
  return {
    hostedSites: config.get('hostedSites'),
    domain: (config.get('dns:domain') as string) || null,
    dnsLessActive: config.get('dnsLess:isActive') === true,
    publicUrl: (config.get('dnsLess:publicUrl') as string) || null,
    coreId: (config.get('core:id') as string) || null,
    staticEntryNames: isPlainObject(staticEntries) ? Object.keys(staticEntries) : []
  };
}

/**
 * Parse `hostedSites` from a boiler config; throws one Error listing every
 * problem. Boot paths use this once the config validation has passed.
 */
function parseHostedSites (config: ConfigReader): Map<string, HostedSite> {
  const { sites, problems } = describeHostedSites(hostedSitesInputFromConfig(config));
  if (problems.length > 0) {
    throw new Error('Invalid hostedSites configuration: ' + problems.join('; '));
  }
  return sites;
}

/**
 * The site names this process withholds (`withholdSiteNames`): sites only a
 * row of the platform store gives, which this process's boot checks did not
 * serve (an account or a core id holds the name). Null until this process
 * has judged the sites a row gives.
 */
let withheldNames: ReadonlySet<string> | null = null;

/**
 * Whether this process's judgement decides the site names this core
 * advertises (`advertisesSiteNames`): set by the processes that serve the
 * sites (the master, the API workers), never by the HFS and previews
 * workers, which judge for their username-rewriters only.
 */
let advertises = false;

/**
 * Sets the site names this process withholds (replacing the previous set):
 * `hostedSiteNames` leaves them out, so this process neither advertises them
 * (the core-info row) nor takes them for a site (the username-rewriters, the
 * reserved names): the account that holds such a name keeps its host.
 * Called by every process that runs the boot checks of the sites a row of
 * the platform store gives (an empty list: none withheld). With `advertise`
 * (the default, the master and the API workers), the judgement also decides
 * what `Platform.registerSelf` advertises; `advertise: false` (the HFS and
 * previews workers, whose judgement may be a fail-closed one) leaves this
 * process on the path of a process that has not judged. `null` forgets the
 * judgement (tests).
 */
function withholdSiteNames (names: Iterable<string> | null, opts: { advertise?: boolean } = {}): void {
  withheldNames = names == null ? null : new Set([...names].map((n) => n.toLowerCase()));
  advertises = names != null && opts.advertise !== false;
}

/**
 * Whether this process's judgement of the row sites decides what this core
 * advertises (`withholdSiteNames` with `advertise`). Any other process (an
 * operator tool, a worker before its own checks, the HFS and previews
 * workers) does not: `Platform.registerSelf` then advertises no row site it
 * does not find advertised already.
 */
function advertisesSiteNames (): boolean {
  return advertises;
}

/** Whether this process withholds the site name (`withholdSiteNames`). */
function isSiteNameWithheld (name: string): boolean {
  return withheldNames != null && withheldNames.has(name.toLowerCase());
}

/**
 * The configured site names (lowercased), valid or not, less those this
 * process withholds (`withholdSiteNames`). Used where a name must be
 * reserved even if the rest of its entry is wrong: the reservation never
 * depends on the entry being servable.
 */
function hostedSiteNames (config: ConfigReader): string[] {
  const raw = config.get('hostedSites');
  if (!isPlainObject(raw)) return [];
  return Object.keys(raw).map((n) => n.toLowerCase()).filter((n) => !isSiteNameWithheld(n));
}

/**
 * The configured site names (lowercased) this core's own values (files,
 * environment: `getLocal`) do not give as they are: the sites a row of the
 * platform store (or the boot cache) adds. Compared on the raw entries, so
 * a superset of `hostedSitesBySource`'s `rowOnly` (never throws). A reader
 * without `getLocal` (a partial configuration) has no row scope: none.
 */
function rowSiteNames (config: ConfigReader & { getLocal?: (key: string) => unknown }): Set<string> {
  const raw = config.get('hostedSites');
  if (!isPlainObject(raw) || typeof config.getLocal !== 'function') return new Set();
  const local = config.getLocal('hostedSites');
  const own = isPlainObject(local) ? local : {};
  return new Set(Object.keys(raw)
    .filter((name) => !Object.hasOwn(own, name) || !isDeepStrictEqual(raw[name], own[name]))
    .map((n) => n.toLowerCase()));
}

export {
  describeHostedSites, hostedSitesInputFromConfig, parseHostedSites, hostedSiteNames, withholdSiteNames, isSiteNameWithheld,
  advertisesSiteNames, rowSiteNames, DNSLESS_ROUTE_SEGMENTS, DISTRIBUTION_NAMES
};
export type { HostedSite, StaticSite, ProxySite, HostedSitesInput, HostedSitesReport, HstsMode };
