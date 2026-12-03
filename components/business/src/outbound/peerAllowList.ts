/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * `cmc.allowedPeerHosts`: the counterparty platforms consent (CMC) exchanges
 * are limited to. `null` or absent: no restriction. A list, even empty: this
 * platform and the listed identity hosts (the host of `user@host`, with its
 * port if any), nothing else.
 *
 * Two questions:
 *   - `hostAllowed(identityHost)`, the rule: exactly this platform's identity
 *     host (the comparison of the identity check's local rule) or a listed one
 *     (case and one trailing dot aside; no subdomain, no wildcard).
 *   - `urlAllowed(url)`, the pre-filter: whether a URL may be contacted at all
 *     before any identity is known (an invite link, a granted endpoint). It is
 *     necessary, never sufficient: it accepts the allowed host itself and one
 *     label below it (the usual shapes of user and registration hosts), so a
 *     sibling host of an allowed domain may be read once; the identity it
 *     claims must still pass `hostAllowed` and the endpoint binding.
 *
 * Not part of the guarded peer fetch: that one also serves OAuth client
 * metadata, JWKS and delegation calls, which are not consent counterparties.
 */

import { normaliseHost, templateProblem, templateShape } from './peerIdentity.ts';

type Problem = { message: string; path: Array<string | number> };
type PeerHostPolicy = {
  // A list is set.
  readonly active: boolean;
  hostAllowed: (identityHost: unknown) => boolean;
  urlAllowed: (url: unknown) => boolean;
};
type PeerHostPolicySettings = {
  allowedPeerHosts: unknown;
  // This platform's identity host, as stamped on its accounts.
  localHost: string | null;
  // `cmc.trustedPeers`: the URLs of an allowed host that is pinned.
  trustedPeers: unknown;
  // `cluster.allowInsecurePeerUrl`: an `http:` pinned template counts.
  allowInsecure: boolean;
  // This platform's own host names.
  isPlatformHost: (hostname: string) => boolean;
};

const MAX_ENTRIES = 1000;
const LABEL_RE = /^[a-z0-9_-]+$/;

type Compiled = { key: string; active: boolean; hosts: Set<string>; pinned: Array<{ kind: 'path' | 'subdomain'; host: string }> };

/**
 * Anything set that is not a list (refused at boot) reads as an empty list: a
 * mistake never opens what it meant to close.
 */
function compile (key: string, s: PeerHostPolicySettings): Compiled {
  const active = s.allowedPeerHosts != null;
  const hosts = new Set<string>();
  const pinned: Compiled['pinned'] = [];
  if (active) {
    for (const entry of [s.localHost, ...(Array.isArray(s.allowedPeerHosts) ? s.allowedPeerHosts : [])]) {
      const h = normaliseHost(entry);
      if (h != null) hosts.add(h);
    }
    for (const pin of Array.isArray(s.trustedPeers) ? s.trustedPeers as Array<{ host?: unknown; api?: unknown } | null> : []) {
      const h = normaliseHost(pin?.host);
      if (h == null || !hosts.has(h) || templateProblem(pin?.api, s.allowInsecure) != null) continue;
      const shape = templateShape(pin!.api as string);
      pinned.push(shape.kind === 'path' ? { kind: 'path', host: shape.host } : { kind: 'subdomain', host: shape.domain });
    }
  }
  return { key, active, hosts, pinned };
}

/** `<one label>.<domain>`. */
function isOneLabelBelow (host: string, domain: string): boolean {
  return host.endsWith('.' + domain) && LABEL_RE.test(host.slice(0, -(domain.length + 1)));
}

/** The settings are read on every call: a change applies to the next one. */
function createPeerHostPolicy (opts: { settings: () => PeerHostPolicySettings }): PeerHostPolicy {
  let compiled: Compiled | null = null;
  function current (): { c: Compiled; s: PeerHostPolicySettings } {
    const s = opts.settings();
    const key = JSON.stringify([s.allowedPeerHosts ?? null, s.localHost, s.trustedPeers ?? null, s.allowInsecure]);
    if (compiled == null || compiled.key !== key) compiled = compile(key, s);
    return { c: compiled, s };
  }
  return {
    get active () {
      return current().c.active;
    },
    hostAllowed (identityHost) {
      const { c } = current();
      if (!c.active) return true;
      const h = normaliseHost(identityHost);
      return h != null && c.hosts.has(h);
    },
    urlAllowed (url) {
      const { c, s } = current();
      if (!c.active) return true;
      let u: URL;
      try {
        u = new URL(url as string);
      } catch (_e) {
        return false;
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const hostname = u.hostname.endsWith('.') ? u.hostname.slice(0, -1) : u.hostname;
      if (hostname === '') return false;
      if (s.isPlatformHost(hostname)) return true;
      const host = u.port === '' ? hostname : hostname + ':' + u.port;
      for (const allowed of c.hosts) {
        if (host === allowed || isOneLabelBelow(host, allowed)) return true;
        // The identity host of a subdomain platform without a domain of its
        // own is `x.<domain>`; its users are on `<label>.<domain>`. Not for
        // `x.<single label>` (`x.org`): that would be a whole top-level domain.
        if (allowed.startsWith('x.') && allowed.indexOf('.', 2) !== -1 && isOneLabelBelow(host, allowed.slice(2))) return true;
      }
      return c.pinned.some((p) => p.kind === 'path' ? host === p.host : isOneLabelBelow(host, p.host));
    },
  };
}

/** No restriction (unit fakes). */
const allowAllPeers: PeerHostPolicy = { active: false, hostAllowed: () => true, urlAllowed: () => true };

/** Boot-time check of `cmc.allowedPeerHosts`; a list of problems (empty when fine). */
function allowedPeerHostsProblems (raw: unknown): Problem[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    return [{ message: 'cmc.allowedPeerHosts must be null (no restriction) or a list of identity hosts', path: ['cmc', 'allowedPeerHosts'] }];
  }
  const problems: Problem[] = [];
  if (raw.length > MAX_ENTRIES) {
    problems.push({ message: `cmc.allowedPeerHosts holds ${raw.length} entries, at most ${MAX_ENTRIES}`, path: ['cmc', 'allowedPeerHosts'] });
  }
  raw.slice(0, MAX_ENTRIES).forEach((entry: unknown, i: number) => {
    if (normaliseHost(entry) == null) {
      problems.push({
        message: `cmc.allowedPeerHosts[${i}] '${String(entry)}' must be a host name, with a port if any (no scheme, path or wildcard; an internationalised name in its xn-- form)`,
        path: ['cmc', 'allowedPeerHosts', i],
      });
    }
  });
  return problems;
}

/** What an operator should know of a usable list; nothing when it is not set. */
function allowedPeerHostsWarnings (raw: unknown, trustedPeers: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const warnings: string[] = [];
  if (raw.length === 0) {
    warnings.push('cmc.allowedPeerHosts is an empty list: consent, chat and system exchanges are limited to this platform (null lifts the restriction)');
  }
  const hosts = new Set(raw.map((h) => normaliseHost(h)));
  // A URL never names the port 443 of https, so it never reads as this host.
  const defaultPort = [...hosts].filter((h) => h?.endsWith(':443'));
  if (defaultPort.length > 0) {
    warnings.push('cmc.allowedPeerHosts names the default port, which no peer URL does; write the host without it: ' + defaultPort.join(', '));
  }
  const unused = (Array.isArray(trustedPeers) ? trustedPeers as Array<{ host?: unknown } | null> : [])
    .map((pin) => normaliseHost(pin?.host))
    .filter((h): h is string => h != null && !hosts.has(h));
  if (unused.length > 0) {
    warnings.push('cmc.trustedPeers pins hosts that cmc.allowedPeerHosts leaves out, their pin does not allow them: ' + unused.join(', '));
  }
  return warnings;
}

export { createPeerHostPolicy, allowAllPeers, allowedPeerHostsProblems, allowedPeerHostsWarnings };
export type { PeerHostPolicy, PeerHostPolicySettings };
