/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The identity of a consent (CMC) counterparty, `{ username, host }`, bound
 * to the endpoint its traffic uses.
 *
 * A peer names itself in content it writes (the offer's `requesterUsername` /
 * `requesterHost`, the accept's `from`). That claim is accepted only when the
 * endpoint the traffic actually uses (the capability URL, the granted
 * `apiEndpoint`, the back-channel endpoint) is exactly the one the claimed
 * host's platform gives that user: its `api` URL template with `{username}`
 * replaced by the claimed username.
 *
 * Where the template comes from, first hit wins:
 *   - local: the claimed host is this platform's identity host: this core's
 *     own `service.api` (no network);
 *   - pinned: the host is listed in `cmc.trustedPeers` (an operator
 *     assertion, no network);
 *   - service info: `<scheme>://<host>/reg/service/info`, then
 *     `<scheme>://reg.<host>/service/info`, read through the guarded peer
 *     fetch (no credentials, 64 KiB, 5 s each, 8 s in all). A template read
 *     this way must be anchored to the claimed host (its host is the claimed
 *     host for a path-style template; the claimed host is `D` or `x.D` for a
 *     `{username}.D` template), so a host cannot vouch for another domain's
 *     users.
 *
 * Templates read from service info are cached per process, by scheme and
 * host (10 min; an unreachable host 60 s; 500 entries). An endpoint mismatch
 * or an unanchored host against a cached template older than 60 s reads it
 * again once before deciding.
 *
 * The trust anchor is the DNS and TLS of the claimed host, the same a browser
 * has. A core is still trusted about its own users; it can no longer speak
 * for the users of another host.
 */

const USERNAME_RE = /^[a-z0-9][a-z0-9-]{3,58}[a-z0-9]$/;
// host[:port], lower case, no userinfo, path, query or fragment characters.
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/;
const MAX_HOST_LENGTH = 253;
const PLACEHOLDER = '{username}';

const TEMPLATE_TTL_MS = 10 * 60 * 1000;
const UNREACHABLE_TTL_MS = 60 * 1000;
const REFETCH_AFTER_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const CANDIDATE_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 8000;
const MAX_SERVICE_INFO_BYTES = 64 * 1024;

type Identity = { username: string; host: string };
type Via = 'local' | 'pinned' | 'service-info';
type UnverifiedCause = 'invalid-claim' | 'service-info-invalid' | 'host-not-anchored' | 'endpoint-mismatch' | 'destination-refused' | 'no-verifier';
type VerifyResult =
  | { ok: true; identity: Identity; endpointIdentity: string; via: Via }
  | { ok: false; reason: 'unverified'; cause: UnverifiedCause; detail: Record<string, unknown> }
  | { ok: false; reason: 'unavailable'; cause: 'service-info-unreachable'; detail: Record<string, unknown> };
type VerifyParams = {
  claimed: { username?: unknown; host?: unknown };
  endpoint: string;
  // Hosts to try, in order, when the claim names no host (an offer of an
  // older core): tried in place of `claimed.host`.
  hostCandidates?: string[];
};
type PeerResponse = { status: number; text?: () => Promise<string>; json?: () => Promise<unknown> };
type PeerFetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal | null; redirect?: string }) => Promise<PeerResponse>;
type VerifierSettings = {
  // This platform's identity host (as stamped on its accounts) and `service.api`.
  localHost: string | null;
  localApi: string | null;
  trustedPeers: unknown;
  allowInsecure: boolean;
};
type Verifier = (params: VerifyParams) => Promise<VerifyResult>;
type TrustedPeer = { host: string; api: string };

/**
 * `protocol//host/path` of an endpoint: credentials and trailing slashes
 * dropped, default port dropped; null if not an http(s) URL, or if it carries
 * a query or a fragment (the string verified must be the string used: the
 * callers append paths to the endpoint as given).
 */
function endpointIdentity (endpoint: unknown): string | null {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return null;
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.search !== '' || u.hash !== '' || endpoint.includes('?') || endpoint.includes('#')) return null;
    return u.protocol + '//' + u.host + u.pathname.replace(/\/+$/, '');
  } catch (_e) {
    return null;
  }
}

/** The endpoint without its credentials, query or fragment (a query can hold `auth=<token>`), for a log line or a failure detail. */
function withoutCredentials (endpoint: string): string {
  try {
    const u = new URL(endpoint);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return truncated(u.toString()) ?? '';
  } catch (_e) {
    return '';
  }
}

const MAX_DETAIL_LENGTH = 256;

/** A peer-supplied string as kept in a failure detail: at most 256 characters. */
function truncated (value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.length > MAX_DETAIL_LENGTH ? value.slice(0, MAX_DETAIL_LENGTH) : value;
}

function normaliseHost (host: unknown): string | null {
  if (typeof host !== 'string') return null;
  let h = host.trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (h.length === 0 || h.length > MAX_HOST_LENGTH || !HOST_RE.test(h)) return null;
  return h;
}

function hostnameOf (host: string): string {
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  const i = host.lastIndexOf(':');
  return i === -1 ? host : host.slice(0, i);
}

function isIpLiteral (host: string): boolean {
  const name = hostnameOf(host);
  return name.startsWith('[') || /^[0-9.]+$/.test(name);
}

/** A problem with an `api` URL template, or null. `allowHttp`: `http:` accepted. */
function templateProblem (api: unknown, allowHttp: boolean): string | null {
  if (typeof api !== 'string' || api.length === 0 || api.length > 2048) return 'not a string';
  if (api.split(PLACEHOLDER).length !== 2) return 'must hold {username} exactly once';
  let u: URL;
  try {
    u = new URL(api.replace(PLACEHOLDER, 'xusernamex0'));
  } catch (_e) {
    return 'not a URL';
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return 'must use https';
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return 'must not carry credentials, a query or a fragment';
  const labels = u.hostname.split('.');
  const inHost = labels[0] === 'xusernamex0' && labels.slice(1).every((l) => !l.includes('xusernamex0'));
  const segments = u.pathname.split('/');
  const inPath = segments.includes('xusernamex0') && segments.filter((s) => s.includes('xusernamex0')).length === 1;
  if (inHost === inPath) return 'must hold {username} as the whole first host label or as a whole path segment';
  return null;
}

/** The template's shape: `{username}` in the host (`{username}.D`, D returned) or in the path (the template's host returned). */
function templateShape (api: string): { kind: 'subdomain'; domain: string } | { kind: 'path'; host: string } {
  const u = new URL(api.replace(PLACEHOLDER, 'xusernamex0'));
  const labels = u.hostname.split('.');
  if (labels[0] === 'xusernamex0') {
    const domain = labels.slice(1).join('.') + (u.port !== '' ? ':' + u.port : '');
    return { kind: 'subdomain', domain };
  }
  return { kind: 'path', host: u.host };
}

/** Whether a template read for `host` may speak for its users. */
function isAnchored (api: string, host: string): boolean {
  const shape = templateShape(api);
  if (shape.kind === 'path') return shape.host === host;
  return host === shape.domain || host === 'x.' + shape.domain;
}

/** Boot-time check of `cmc.trustedPeers`; a list of problems (empty when fine). */
function trustedPeersProblems (raw: unknown, allowHttp: boolean): Array<{ message: string; path: Array<string | number> }> {
  const problems: Array<{ message: string; path: Array<string | number> }> = [];
  if (raw == null) return problems;
  if (!Array.isArray(raw)) {
    problems.push({ message: 'cmc.trustedPeers must be a list of { host, api }', path: ['cmc', 'trustedPeers'] });
    return problems;
  }
  raw.forEach((entry: unknown, i: number) => {
    const e = entry as { host?: unknown; api?: unknown } | null;
    if (e == null || typeof e !== 'object' || Array.isArray(e)) {
      problems.push({ message: `cmc.trustedPeers[${i}] must be an object { host, api }`, path: ['cmc', 'trustedPeers', i] });
      return;
    }
    if (normaliseHost(e.host) == null) {
      problems.push({ message: `cmc.trustedPeers[${i}].host '${String(e.host)}' must be a host name, with a port if any`, path: ['cmc', 'trustedPeers', i, 'host'] });
    }
    const problem = templateProblem(e.api, allowHttp);
    if (problem != null) {
      problems.push({ message: `cmc.trustedPeers[${i}].api '${String(e.api)}' ${problem}`, path: ['cmc', 'trustedPeers', i, 'api'] });
    }
  });
  return problems;
}

function pinnedApiFor (raw: unknown, host: string, allowHttp: boolean): string | null {
  if (!Array.isArray(raw)) return null;
  for (const entry of raw as TrustedPeer[]) {
    if (entry == null || typeof entry !== 'object') continue;
    if (normaliseHost(entry.host) !== host) continue;
    if (templateProblem(entry.api, allowHttp) != null) continue;
    return entry.api;
  }
  return null;
}

// ---- cache of templates read from service info ----

type CacheEntry = { api: string | null; at: number };
const cache = new Map<string, CacheEntry>();

function cacheGet (host: string, now: number): CacheEntry | null {
  const e = cache.get(host);
  if (e == null) return null;
  const ttl = e.api == null ? UNREACHABLE_TTL_MS : TEMPLATE_TTL_MS;
  if (now - e.at >= ttl) {
    cache.delete(host);
    return null;
  }
  return e;
}

function cacheSet (host: string, api: string | null, now: number): void {
  cache.delete(host);
  cache.set(host, { api, at: now });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest == null) break;
    cache.delete(oldest);
  }
}

/** Tests: forget every template read from service info. */
function resetPeerIdentityCacheForTests (): void {
  cache.clear();
}

// ---- service info lookup ----

type Lookup = { api: string } | { refused: string } | { unreachable: string };

async function readServiceInfo (fetchFn: PeerFetchLike, url: string, signal: AbortSignal): Promise<{ api: string } | { refused: string } | { next: string }> {
  let res: PeerResponse;
  try {
    res = await fetchFn(url, { method: 'GET', headers: { accept: 'application/json' }, signal, redirect: 'error' });
  } catch (err: unknown) {
    const e = err as { code?: unknown; kind?: unknown; message?: unknown };
    if (e?.code === 'EPEERREFUSED') return { refused: String(e.kind ?? 'refused') };
    return { next: 'unreachable: ' + String(e?.message ?? err) };
  }
  if (res.status < 200 || res.status >= 300) return { next: 'status ' + res.status };
  let body: unknown;
  try {
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (text.length > MAX_SERVICE_INFO_BYTES) return { next: 'answer too large' };
      body = JSON.parse(text);
    } else if (typeof res.json === 'function') {
      body = await res.json();
    }
  } catch (_e) {
    return { next: 'not JSON' };
  }
  const api = (body != null && typeof body === 'object' && !Array.isArray(body)) ? (body as { api?: unknown }).api : undefined;
  if (typeof api !== 'string') return { next: 'no api' };
  return { api };
}

async function lookupServiceInfo (fetchFn: PeerFetchLike, scheme: string, host: string): Promise<Lookup> {
  const candidates = [scheme + '//' + host + '/reg/service/info'];
  if (!isIpLiteral(host)) candidates.push(scheme + '//reg.' + host + '/service/info');
  const started = Date.now();
  const misses: string[] = [];
  // A refused candidate (a redirect, an oversized answer, a refused address)
  // does not end the lookup: an apex that redirects to a website must not
  // hide `reg.<host>`. Refused only when no candidate gave a template and at
  // least one was refused (the first refusal's kind).
  let refused: string | null = null;
  for (const url of candidates) {
    const remaining = TOTAL_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(CANDIDATE_TIMEOUT_MS, remaining));
    try {
      const r = await readServiceInfo(fetchFn, url, controller.signal);
      if ('api' in r) return r;
      if ('refused' in r) refused ??= r.refused;
      else misses.push(r.next);
    } finally {
      clearTimeout(timer);
    }
  }
  if (refused != null) return { refused };
  return { unreachable: misses.join('; ') || 'timeout' };
}

// ---- the verifier ----

/**
 * Build a verifier. `settings()` is read on every call (a config change
 * applies to the next call); `fetch` is the guarded peer fetch (its address,
 * scheme and redirect rules apply to the service-info reads).
 */
function createPeerIdentityVerifier (opts: {
  fetch: PeerFetchLike;
  settings: () => VerifierSettings;
  now?: () => number;
}): Verifier {
  const now = opts.now ?? Date.now;
  // One lookup in flight per (scheme, host): concurrent claims share it.
  const inFlight = new Map<string, Promise<Lookup>>();
  function sharedLookup (scheme: string, host: string): Promise<Lookup> {
    const key = scheme + '//' + host;
    let p = inFlight.get(key);
    if (p == null) {
      p = lookupServiceInfo(opts.fetch, scheme, host).finally(() => inFlight.delete(key));
      inFlight.set(key, p);
    }
    return p;
  }

  // `host` is the normalised form every check uses; `givenHost` the host as
  // claimed (trimmed, lower case, a trailing dot kept), returned in the
  // identity: relationships recorded before the check carry the stamped
  // spelling, and the slugs compare case-blind.
  async function verifyOne (username: string, host: string, givenHost: string, endpoint: string, endpointId: string, settings: VerifierSettings): Promise<VerifyResult> {
    const claimed = { username, host: givenHost };
    const endpointForDetail = withoutCredentials(endpoint);
    const unverified = (cause: UnverifiedCause, extra: Record<string, unknown> = {}): VerifyResult =>
      ({ ok: false, reason: 'unverified', cause, detail: { claimed, endpoint: endpointForDetail, cause, ...extra } });
    const matches = (api: string): boolean => endpointIdentity(api.replace(PLACEHOLDER, username)) === endpointId;

    // Local: this platform's own users.
    const localHost = normaliseHost(settings.localHost);
    if (localHost != null && localHost === host && typeof settings.localApi === 'string' && settings.localApi.includes(PLACEHOLDER)) {
      if (!matches(settings.localApi)) return unverified('endpoint-mismatch', { via: 'local' });
      return { ok: true, identity: claimed, endpointIdentity: endpointId, via: 'local' };
    }
    // Pinned by the operator.
    const pinned = pinnedApiFor(settings.trustedPeers, host, settings.allowInsecure);
    if (pinned != null) {
      if (!matches(pinned)) return unverified('endpoint-mismatch', { via: 'pinned' });
      return { ok: true, identity: claimed, endpointIdentity: endpointId, via: 'pinned' };
    }
    // Service info of the claimed host.
    const scheme = new URL(endpoint).protocol;
    const judge = (api: string): VerifyResult | null => {
      if (templateProblem(api, settings.allowInsecure) != null) return unverified('service-info-invalid');
      if (!isAnchored(api, host)) return unverified('host-not-anchored');
      if (!matches(api)) return unverified('endpoint-mismatch', { via: 'service-info' });
      return null;
    };
    // The template is cached per scheme and host: an `http:` read (allowed
    // with `cluster.allowInsecurePeerUrl`) never answers an `https:` claim.
    const cacheKey = scheme + '//' + host;
    const cached = cacheGet(cacheKey, now());
    if (cached != null && cached.api == null) {
      return { ok: false, reason: 'unavailable', cause: 'service-info-unreachable', detail: { claimed, cause: 'service-info-unreachable' } };
    }
    if (cached != null && cached.api != null) {
      const verdict = judge(cached.api);
      if (verdict == null) return { ok: true, identity: claimed, endpointIdentity: endpointId, via: 'service-info' };
      const stale = now() - cached.at >= REFETCH_AFTER_MS;
      const cause = (verdict as { cause?: string }).cause;
      if (!stale || (cause !== 'endpoint-mismatch' && cause !== 'host-not-anchored')) return verdict;
    }
    const looked = await sharedLookup(scheme, host);
    if ('refused' in looked) return unverified('destination-refused', { kind: looked.refused });
    if ('unreachable' in looked) {
      cacheSet(cacheKey, null, now());
      return { ok: false, reason: 'unavailable', cause: 'service-info-unreachable', detail: { claimed, cause: 'service-info-unreachable' } };
    }
    cacheSet(cacheKey, looked.api, now());
    const verdict = judge(looked.api);
    if (verdict != null) return verdict;
    return { ok: true, identity: claimed, endpointIdentity: endpointId, via: 'service-info' };
  }

  return async function verifyPeerIdentity (params: VerifyParams): Promise<VerifyResult> {
    const settings = opts.settings();
    const endpoint = typeof params?.endpoint === 'string' ? params.endpoint : '';
    const endpointId = endpointIdentity(endpoint);
    const rawUsername = params?.claimed?.username;
    const username = typeof rawUsername === 'string' ? rawUsername.toLowerCase() : '';
    const hosts: Array<{ host: string; given: string }> = [];
    if (params?.claimed?.host != null) {
      const h = normaliseHost(params.claimed.host);
      if (h != null) hosts.push({ host: h, given: String(params.claimed.host).trim().toLowerCase() });
    } else {
      for (const c of params?.hostCandidates ?? []) {
        const h = normaliseHost(c);
        if (h != null && !hosts.some((x) => x.host === h)) hosts.push({ host: h, given: String(c).trim().toLowerCase() });
      }
    }
    if (endpointId == null || !USERNAME_RE.test(username) || hosts.length === 0) {
      return {
        ok: false,
        reason: 'unverified',
        cause: 'invalid-claim',
        detail: {
          claimed: { username: truncated(rawUsername), host: truncated(params?.claimed?.host) },
          endpoint: withoutCredentials(endpoint),
          cause: 'invalid-claim',
        },
      };
    }
    let firstFailure: VerifyResult | null = null;
    let unavailable: VerifyResult | null = null;
    for (const { host, given } of hosts) {
      const r = await verifyOne(username, host, given, endpoint, endpointId, settings);
      if (r.ok) return r;
      if (r.reason === 'unavailable') unavailable ??= r;
      else firstFailure ??= r;
    }
    // An unreachable candidate may be the right one: the verdict waits for it.
    return (unavailable ?? firstFailure)!;
  };
}

/** The verdict a caller gets without a verifier wired: refused. */
function noVerifierResult (claimed: { username?: unknown; host?: unknown }, endpoint: string): VerifyResult {
  return {
    ok: false,
    reason: 'unverified',
    cause: 'no-verifier',
    detail: { claimed: { username: truncated(claimed?.username), host: truncated(claimed?.host) }, endpoint: withoutCredentials(endpoint), cause: 'no-verifier' },
  };
}

export {
  normaliseHost,
  templateShape,
  pinnedApiFor,
  endpointIdentity,
  withoutCredentials,
  truncated,
  templateProblem,
  isAnchored,
  trustedPeersProblems,
  createPeerIdentityVerifier,
  noVerifierResult,
  resetPeerIdentityCacheForTests,
  TEMPLATE_TTL_MS,
  UNREACHABLE_TTL_MS,
  REFETCH_AFTER_MS,
};
export type { VerifyResult, VerifyParams, Verifier, VerifierSettings, Identity as PeerIdentity, PeerFetchLike };
