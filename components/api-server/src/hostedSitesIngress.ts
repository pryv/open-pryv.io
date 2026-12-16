/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import send from 'send';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { Logger } from '@pryv/boiler';
import type { HostedSite, ProxySite, StaticSite } from 'business/src/hostedSites.ts';
import { redactUrl } from 'utils/src/redactUrl.ts';
import { guardedLookup } from 'business/src/types.ts';
import { checkStaticSiteFolders, checkHostedSitesAtBoot, checkHostedSitesWithRows, hostedSitesToServe } from 'business/src/platformConfig/siteSources.ts';
import { failIngress, hasEncodedSeparatorOrDotSegment } from './ingressGuard.ts';

/**
 * The guarded lookup as the agent calls it: Node gives a family as a number
 * or as `IPv4` / `IPv6`.
 */
const guardedAgentLookup: net.LookupFunction = (hostname, options, callback) => {
  const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
  guardedLookup(hostname, { family, hints: options.hints, all: options.all }, callback);
};

/**
 * In-process dispatcher for hosted sites: a reserved platform name that
 * serves a static folder or a fixed upstream instead of a user account.
 *
 * It sits in front of the HFS dispatcher and the API: site traffic never
 * crosses the API middleware (JSON parser, CORS, username rewriting, auth).
 *
 * Match rule per topology:
 *   - DNS topology (dnsLess off, dns.domain set): Host `<name>.<dns.domain>`.
 *   - dnsLess: path prefix `/<name>/` (`/<name>` answers 301 to `/<name>/`).
 *     Same origin as the API there: bundles use relative paths, or that base.
 *
 * Static sites behave like GitHub Pages: `index.html` for folders, `.html`
 * extension fallback, `404.html` (status 404) for misses, dotfiles and
 * anything resolving outside the folder answer 404. Proxy sites forward GET
 * and HEAD to a fixed upstream with allow-listed headers both ways, plus the
 * upstream's Content-Security-Policy and Permissions-Policy.
 *
 * Known limitation: `/socket.io/*` on a site host is taken by Socket.IO,
 * which is attached to the same server ahead of every other listener.
 */

type Fallback = (req: IncomingMessage, res: ServerResponse) => void;

// Idle time on the upstream connection in either direction.
const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 30_000;

/** Request headers forwarded to a proxy upstream; nothing else is. */
const FORWARDED_REQUEST_HEADERS = [
  'accept', 'accept-encoding', 'accept-language', 'if-none-match', 'if-modified-since', 'range', 'user-agent'
];
/** Upstream response headers passed to the client; nothing else is. */
const FORWARDED_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges',
  'cache-control', 'expires', 'etag', 'last-modified', 'vary', 'location'
];

const HSTS_VALUE = 'max-age=31536000';

type Match = { site: HostedSite; subPath: string; search: string; prefix: string } | { site: HostedSite; redirect: string } | null;

/**
 * Anti-framing headers of a site: `frame-ancestors 'none'` + `X-Frame-Options:
 * DENY` unless the site lists its allowed ancestors. X-Frame-Options cannot
 * express a list, so it is only kept for `'none'` (DENY) or `'self'` alone
 * (SAMEORIGIN); browsers that know CSP ignore it anyway.
 */
function frameHeadersOf (site: HostedSite): Record<string, string> {
  const ancestors = site.frameAncestors ?? ["'none'"];
  const headers: Record<string, string> = { 'content-security-policy': 'frame-ancestors ' + ancestors.join(' ') };
  if (ancestors.length === 1 && ancestors[0] === "'none'") headers['x-frame-options'] = 'DENY';
  if (ancestors.length === 1 && ancestors[0] === "'self'") headers['x-frame-options'] = 'SAMEORIGIN';
  return headers;
}

/**
 * Headers added to every answer of a site: the anti-framing ones, then the
 * operator's. An operator CSP is sent as a second policy, so browsers enforce
 * both: it can tighten framing, only `frameAncestors` can relax it.
 */
function responseHeadersOf (site: HostedSite): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = frameHeadersOf(site);
  for (const [name, value] of Object.entries(site.headers)) {
    headers[name] = name === 'content-security-policy' ? [headers[name] as string, value] : value;
  }
  return headers;
}

/**
 * The upstream's own policies, on a proxied answer that already carries the
 * site's headers. Its CSP is sent as a further policy: browsers enforce every
 * policy, so it can narrow but never relax the anti-framing one. Its
 * Permissions-Policy is kept unless the operator sets one for the site.
 */
function addUpstreamPolicies (outHeaders: OutgoingHttpHeaders, proxyRes: IncomingMessage) {
  // A string-typed name: Node types this header as a single string, we send a list of policies.
  const cspName: string = 'content-security-policy';
  const upstreamCsp = proxyRes.headers[cspName];
  if (upstreamCsp != null) {
    const own = outHeaders[cspName];
    outHeaders[cspName] = [
      ...(Array.isArray(own) ? own : [String(own)]),
      ...(Array.isArray(upstreamCsp) ? upstreamCsp : [upstreamCsp])
    ];
  }
  const upstreamPermissions = proxyRes.headers['permissions-policy'];
  if (upstreamPermissions != null && outHeaders['permissions-policy'] == null) {
    outHeaders['permissions-policy'] = upstreamPermissions;
  }
}

/**
 * Whether an answer carries Strict-Transport-Security. `auto` (default) looks
 * at this core's socket only; behind a proxy that terminates TLS the operator
 * sets `always`. No request header (e.g. X-Forwarded-Proto) is trusted.
 */
function sendsHsts (req: IncomingMessage, site: HostedSite): boolean {
  if (site.hsts === 'always') return true;
  if (site.hsts === 'never') return false;
  return (req.socket as TLSSocket).encrypted === true;
}

function plain (res: ServerResponse, status: number, message: string, extra: OutgoingHttpHeaders = {}, head = false) {
  const body = message + '\n';
  res.writeHead(status, Object.assign({
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  }, extra));
  res.end(head ? undefined : body);
}

function buildHostedSitesIngress (opts: {
  sites: Map<string, HostedSite>;
  domain: string | null;
  dnsLess: boolean;
  logger: Logger;
  upstreamIdleTimeoutMs?: number;
  /**
   * Proxy sites whose upstream a row of the platform store gives
   * (`hostedSitesToServe`): fetched over https only, never from an IP
   * address, through the guarded lookup of the event types source (an
   * address that resolves to a private, loopback or link-local address is
   * refused when the socket connects, answered 502), on sockets of their own
   * (never one opened for an unguarded upstream). Required of a typed caller
   * (the server states which sites are guarded, an empty set when none).
   */
  guardedSites: ReadonlySet<string>;
}) {
  const { sites, logger } = opts;
  const guardedSites: ReadonlySet<string> = opts.guardedSites ?? new Set<string>();
  const domain = (opts.domain || '').toLowerCase() || null;
  const dnsLess = opts.dnsLess === true;
  const upstreamIdleTimeoutMs = opts.upstreamIdleTimeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
  const guardedAgent = guardedSites.size === 0 ? null : new https.Agent({ keepAlive: true, lookup: guardedAgentLookup });
  // A guarded upstream the guarded lookup would not see: http, or an IP
  // address (Node connects to an address without a lookup). Answered 502.
  const guardedRefused = new Set<string>();
  for (const site of sites.values()) {
    if (site.kind !== 'proxy' || !guardedSites.has(site.name)) continue;
    const upstream = new URL(site.upstream);
    if (upstream.protocol !== 'https:' || net.isIP(upstream.hostname.replace(/^\[|\]$/g, '')) !== 0) guardedRefused.add(site.name);
  }

  if (sites.size > 0 && !dnsLess && domain == null) {
    throw new Error('hostedSites needs dns.domain (Host match) or dnsLess (path prefix)');
  }
  const byHost = new Map<string, HostedSite>();
  for (const site of sites.values()) {
    if (site.kind === 'proxy') {
      const upstreamHost = new URL(site.upstream).hostname.toLowerCase();
      if (domain != null && (upstreamHost === domain || upstreamHost.endsWith('.' + domain))) {
        throw new Error(`hostedSites.${site.name}.proxy points at this platform (${upstreamHost})`);
      }
    }
    if (domain != null) byHost.set(site.name + '.' + domain, site);
  }
  // One line per site as this dispatcher serves it: the mark tells the
  // upstreams it fetches through the guarded lookup.
  for (const site of sites.values()) {
    logger.info(`hosted site ${site.name}: ${site.kind === 'static' ? 'static ' + site.root : 'proxy ' + redactUrl(site.upstream)}${guardedSites.has(site.name) ? ' (platform store)' : ''}`);
  }
  const responseHeaders = new Map<string, OutgoingHttpHeaders>();
  for (const site of sites.values()) responseHeaders.set(site.name, responseHeadersOf(site));
  const headersOf = (site: HostedSite) => responseHeaders.get(site.name) as OutgoingHttpHeaders;
  // Static roots resolved once: the containment check compares real paths.
  const realRoots = new Map<string, string>();
  for (const site of sites.values()) {
    if (site.kind === 'static') {
      try { realRoots.set(site.name, fs.realpathSync(site.root)); } catch { realRoots.set(site.name, site.root); }
    }
  }

  function match (req: IncomingMessage): Match {
    if (sites.size === 0 || req.url == null) return null;
    // Origin-form only: prefixing keeps `//x/y` a path instead of a host.
    if (!req.url.startsWith('/')) return null;
    let url: URL;
    try { url = new URL('http://placeholder' + req.url); } catch { return null; }
    if (!dnsLess) {
      const host = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
      const site = byHost.get(host);
      if (site == null) return null;
      return { site, subPath: url.pathname, search: url.search, prefix: '/' };
    }
    const m = /^\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
    if (m == null) return null;
    const site = sites.get(m[1]);
    if (site == null) return null;
    if (m[2] == null) return { site, redirect: '/' + site.name + '/' + url.search };
    return { site, subPath: m[2], search: url.search, prefix: '/' + site.name + '/' };
  }

  function setSiteHeaders (req: IncomingMessage, res: ServerResponse, site: HostedSite) {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    if (sendsHsts(req, site)) res.setHeader('strict-transport-security', HSTS_VALUE);
    for (const [name, value] of Object.entries(headersOf(site))) res.setHeader(name, value as string | string[]);
  }

  // ---------------------------------------------------------------- static

  async function notFound (req: IncomingMessage, res: ServerResponse, site: StaticSite, root: string) {
    const head = req.method === 'HEAD';
    const page = await resolveInside(root, path.join(root, '404.html'));
    if (page != null) {
      try {
        const body = await fs.promises.readFile(page);
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length });
        res.end(head ? undefined : body);
        return;
      } catch (err) {
        logger.debug(`[hosted-sites] ${site.name}: 404.html unreadable: ${(err as Error).message}`);
      }
    }
    plain(res, 404, 'Not Found', {}, head);
  }

  /** Real path of `candidate` if it exists and stays under `root`, else null. */
  async function resolveInside (root: string, candidate: string): Promise<string | null> {
    let real: string;
    try { real = await fs.promises.realpath(candidate); } catch { return null; }
    if (real !== root && !real.startsWith(root + path.sep)) return null;
    return real;
  }

  async function isFile (p: string): Promise<boolean> {
    try { return (await fs.promises.stat(p)).isFile(); } catch { return false; }
  }

  async function isDirectory (p: string): Promise<boolean> {
    try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
  }

  async function serveStatic (req: IncomingMessage, res: ServerResponse, site: StaticSite, subPath: string, search: string, prefix: string) {
    const root = realRoots.get(site.name) as string;
    let decoded: string;
    try { decoded = decodeURIComponent(subPath); } catch { plain(res, 400, 'Bad Request', {}, req.method === 'HEAD'); return; }
    if (decoded.includes('\0')) { plain(res, 400, 'Bad Request', {}, req.method === 'HEAD'); return; }
    const segments = decoded.split('/').filter((s) => s !== '');
    // `..` and dotfiles (e.g. a `.git` folder) do not exist as far as clients know
    if (segments.some((s) => s.startsWith('.'))) { await notFound(req, res, site, root); return; }
    const candidate = path.join(root, ...segments);

    let file: string | null = null;
    if (decoded.endsWith('/')) {
      file = await resolveInside(root, path.join(candidate, 'index.html'));
    } else {
      const real = await resolveInside(root, candidate);
      if (real != null && await isDirectory(real)) {
        // a folder without its trailing slash: relative asset URLs need it
        res.writeHead(301, { location: prefix + segments.map(encodeURIComponent).join('/') + '/' + search, 'content-length': 0 });
        res.end();
        return;
      }
      if (real != null && await isFile(real)) file = real;
      if (file == null && path.extname(candidate) === '') {
        file = await resolveInside(root, candidate + '.html');
      }
    }
    if (file == null || !(await isFile(file))) { await notFound(req, res, site, root); return; }

    const relative = path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/');
    const stream = send(req, '/' + relative, {
      root,
      index: false,
      extensions: false,
      dotfiles: 'ignore',
      maxAge: 0
    });
    // The operator's headers win over what send sets (e.g. cache-control)
    stream.on('headers', (out: ServerResponse) => {
      for (const [name, value] of Object.entries(headersOf(site))) out.setHeader(name, value as string | string[]);
    });
    stream.on('error', (err: Error & { status?: number; headers?: OutgoingHttpHeaders }) => {
      if (res.headersSent) { res.destroy(); return; }
      if (err.status === 403 || err.status === 404) {
        notFound(req, res, site, root).catch(() => res.destroy());
        return;
      }
      if (err.status != null && err.status < 500) {
        // e.g. 416 carries the Content-Range of the full file
        plain(res, err.status, http.STATUS_CODES[err.status] || 'Error', err.headers || {}, req.method === 'HEAD');
        return;
      }
      logger.warn(`[hosted-sites] ${site.name}: ${err.message}`);
      plain(res, 500, 'Internal Server Error', {}, req.method === 'HEAD');
    });
    stream.pipe(res);
  }

  // ----------------------------------------------------------------- proxy

  /**
   * An upstream `Location` as the site's own address, or null when it leaves
   * the upstream base (another origin, or a path outside the base): the site
   * never sends its visitors off the platform's name.
   */
  function rewriteLocation (location: string, site: ProxySite, prefix: string, target: URL): string | null {
    const base = new URL(site.upstream);
    let resolved: URL;
    try { resolved = new URL(location, target); } catch { return null; }
    if (resolved.origin !== base.origin || resolved.username !== '' || resolved.password !== '') return null;
    let rest: string;
    if (resolved.pathname.startsWith(base.pathname)) rest = resolved.pathname.slice(base.pathname.length);
    else if (resolved.pathname + '/' === base.pathname) rest = '';
    else return null;
    // `<base>/host/x` (a double slash after the base) would read as `//host/x`
    // with the `/` prefix of the DNS topology: another host for a browser.
    rest = rest.replace(/^\/+/, '');
    return prefix + rest + resolved.search + resolved.hash;
  }

  function proxy (req: IncomingMessage, res: ServerResponse, site: ProxySite, subPath: string, search: string, prefix: string) {
    // Before any answer, so 400 / 502 / 504 carry them too
    setSiteHeaders(req, res, site);
    // An upstream that decodes the path before normalising it would read
    // `%2F..%2F` as `/../` and serve outside the configured base path: encoded
    // separators, and dot segments once decoded, never reach it.
    if (hasEncodedSeparatorOrDotSegment(subPath)) {
      plain(res, 400, 'Bad Request', {}, req.method === 'HEAD');
      return;
    }
    const base = new URL(site.upstream);
    const target = new URL(site.upstream);
    // Assigning the path cannot change the host, whatever the request holds.
    target.pathname = base.pathname + subPath.replace(/^\/+/, '');
    // `forwardQuery: false`: the page's query (filters, sections) stays out of the upstream's logs.
    target.search = site.forwardQuery === false ? '' : search;
    if (target.host !== base.host || target.protocol !== base.protocol) {
      plain(res, 400, 'Bad Request', {}, req.method === 'HEAD');
      return;
    }
    const headers: OutgoingHttpHeaders = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (value != null) headers[name] = value;
    }
    const guarded = guardedSites.has(site.name);
    if (guarded && (guardedRefused.has(site.name) || guardedAgent == null)) {
      logger.warn(`[hosted-sites] ${site.name}: an upstream of the platform store is fetched over https from a host name only, answered 502 ${redactUrl(req.url)}`);
      plain(res, 502, 'Bad Gateway', {}, req.method === 'HEAD');
      return;
    }
    const client = target.protocol === 'https:' ? https : http;
    const requestOptions = guarded ? { method: req.method, headers, agent: guardedAgent as https.Agent } : { method: req.method, headers };
    const proxyReq = client.request(target, requestOptions, (proxyRes: IncomingMessage) => {
      if (res.destroyed) {
        proxyRes.destroy();
        return;
      }
      const outHeaders: OutgoingHttpHeaders = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = proxyRes.headers[name];
        if (value == null) continue;
        if (name === 'location') {
          const location = rewriteLocation(String(value), site, prefix, target);
          if (location == null) {
            // e.g. the upstream host moved to another domain: answer an error
            // rather than send the visitor away from this platform.
            proxyRes.resume();
            logger.warn(`[hosted-sites] ${site.name}: the upstream redirects outside ${redactUrl(site.upstream)}, answered 502 ${redactUrl(req.url)}`);
            plain(res, 502, 'Bad Gateway', {}, req.method === 'HEAD');
            return;
          }
          outHeaders[name] = location;
        } else {
          outHeaders[name] = value;
        }
      }
      // The operator's headers win over the upstream's
      Object.assign(outHeaders, headersOf(site));
      addUpstreamPolicies(outHeaders, proxyRes);
      try {
        res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
      } catch (err) {
        // A throw here is in the client request's callback: it would end the worker.
        proxyRes.destroy();
        failIngress(req, res, err, logger, `[hosted-sites] ${site.name}:`);
        return;
      }
      pipeline(proxyRes, res, (err: NodeJS.ErrnoException | null) => {
        if (err != null) logger.debug(`[hosted-sites] ${site.name}: response ended early ${redactUrl(req.url)}: ${err.code ?? err.message}`);
      });
    });

    let upstreamTimedOut = false;
    proxyReq.setTimeout(upstreamIdleTimeoutMs, () => {
      upstreamTimedOut = true;
      proxyReq.destroy();
      if (res.destroyed) return;
      logger.warn(`[hosted-sites] ${site.name}: upstream idle for ${upstreamIdleTimeoutMs} ms ${redactUrl(req.url)}`);
      if (!res.headersSent) plain(res, 504, 'Gateway Timeout', {}, req.method === 'HEAD');
      else res.destroy();
    });
    proxyReq.on('error', (err: Error) => {
      if (upstreamTimedOut || res.destroyed) {
        logger.debug(`[hosted-sites] ${site.name}: upstream request dropped ${redactUrl(req.url)}: ${err.message}`);
        return;
      }
      logger.warn(`[hosted-sites] ${site.name}: upstream error ${redactUrl(req.url)}: ${err.message}`);
      if (!res.headersSent) plain(res, 502, 'Bad Gateway', {}, req.method === 'HEAD');
      else res.destroy();
    });
    // The client left before the answer was complete: release the upstream.
    res.once('close', () => {
      if (!res.writableFinished) proxyReq.destroy();
    });
    proxyReq.end();
  }

  // -------------------------------------------------------------- dispatch

  return function dispatch (req: IncomingMessage, res: ServerResponse, fallback: Fallback): void {
    const m = match(req);
    if (m == null) {
      fallback(req, res);
      return;
    }
    // Sites take no request body: discard whatever came so the client can finish.
    req.resume();
    if ('redirect' in m) {
      setSiteHeaders(req, res, m.site);
      res.writeHead(301, { location: m.redirect, 'content-length': 0 });
      res.end();
      return;
    }
    const { site, subPath, search, prefix } = m;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      setSiteHeaders(req, res, site);
      plain(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
      return;
    }
    if (site.kind === 'proxy') {
      proxy(req, res, site, subPath, search, prefix);
      return;
    }
    setSiteHeaders(req, res, site);
    serveStatic(req, res, site, subPath, search, prefix).catch((err: Error) => {
      logger.warn(`[hosted-sites] ${site.name}: ${err.message}`);
      if (!res.headersSent) plain(res, 500, 'Internal Server Error', {}, req.method === 'HEAD');
      else res.destroy();
    });
  };
}

// The boot checks live with the sources of the sites (business), shared by
// every process that judges them: the master, the API, HFS and previews workers.
export { buildHostedSitesIngress, checkStaticSiteFolders, checkHostedSitesAtBoot, checkHostedSitesWithRows, hostedSitesToServe };
