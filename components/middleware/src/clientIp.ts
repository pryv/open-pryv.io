/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import proxyaddr from 'proxy-addr';

/**
 * The client address of a request, for the audit log (`source.ip`) and every
 * other place that records who called.
 *
 * `X-Forwarded-For` is only believed when it comes from a trusted proxy
 * (`http.trustedProxies`, default `['loopback']`): the chain is read from the
 * right, trusted hops are skipped, and the first untrusted address is the
 * client. A request whose TCP peer is not trusted gets the peer, whatever
 * header it sent. Without this, any client reaching the core directly could
 * choose the address written to the audit log.
 */

type TrustFn = (addr: string, index: number) => boolean;

type RequestLike = {
  headers: IncomingHttpHeaders;
  socket?: { remoteAddress?: string } | null;
  connection?: { remoteAddress?: string } | null;
};

const DEFAULT_TRUSTED_PROXIES: string[] = ['loopback'];

let trustedList: string[] = DEFAULT_TRUSTED_PROXIES;
let trustFn: TrustFn = proxyaddr.compile(DEFAULT_TRUSTED_PROXIES);

/**
 * Why one `http.trustedProxies` entry cannot be used, or null. Besides entries proxy-addr cannot
 * compile, a subnet must match its own base address: an IPv4-mapped IPv6 subnet with a short prefix
 * (`::ffff:10.0.0.0/8` instead of `::ffff:10.0.0.0/104`) matches no client at all, so the proxy it
 * was meant to name would be recorded instead of the client.
 */
function trustedProxyEntryProblem (entry: string): string | null {
  let trust: TrustFn;
  try {
    trust = proxyaddr.compile([entry]);
  } catch (e) {
    return (e as Error).message;
  }
  const slash = entry.indexOf('/');
  if (slash > 0 && !trust(entry.slice(0, slash), 0)) {
    return 'matches no client address (an IPv4-mapped IPv6 subnet needs a prefix of 96 or more, ' +
      'e.g. ::ffff:10.0.0.0/104; or write it in IPv4 notation, e.g. 10.0.0.0/8)';
  }
  return null;
}

/**
 * True when a list trusts a documentation-only address (TEST-NET-2, the IPv6 discard prefix): it
 * then trusts every client, so any client could choose the address recorded for it.
 */
function trustsEveryClient (trust: TrustFn): boolean {
  return trust('198.51.100.7', 0) || trust('100::7', 0);
}

const TRUSTS_EVERY_CLIENT = 'trusts every client address (an entry such as ::/1 or ::ffff:0.0.0.0/96), ' +
  'so any client could choose the address recorded for it';

/**
 * Sets the trusted proxies for this process. Called once per process at app
 * setup with `http.trustedProxies`; `null`/`undefined` keeps the default.
 * Throws, keeping the previous list, on an entry that cannot be used or on a
 * list that trusts every client (the config validator reports those before
 * boot; this also covers processes that start without it).
 */
function configureTrustedProxies (list: string[] | null | undefined): void {
  const next = list == null ? DEFAULT_TRUSTED_PROXIES : list;
  for (const entry of next) {
    const problem = trustedProxyEntryProblem(entry);
    if (problem != null) throw new Error(`http.trustedProxies '${entry}': ${problem}`);
  }
  const compiled = proxyaddr.compile(next);
  if (trustsEveryClient(compiled)) throw new Error('http.trustedProxies ' + TRUSTS_EVERY_CLIENT);
  trustFn = compiled;
  trustedList = next;
}

/** The current compiled trust function. */
function trustedProxyFn (): TrustFn {
  return trustFn;
}

/**
 * For express's `trust proxy` setting: always defers to the current list, so
 * a later `configureTrustedProxies` reaches `req.ip` / `req.protocol` too.
 */
function expressTrustProxy (addr: string, index: number): boolean {
  return trustFn(addr, index);
}

/** The configured list (a copy), e.g. to restore it after a test changed it. */
function currentTrustedProxies (): string[] {
  return [...trustedList];
}

/** The configured list, for the boot log. */
function trustedProxiesSummary (): string {
  return trustedList.length === 0 ? '[] (X-Forwarded-For never read)' : '[' + trustedList.join(', ') + ']';
}

type ConfigProblem = { message: string, path: Array<string | number> };

/**
 * Boot-time check of `http.trustedProxies` (used by the config validator):
 * problems refuse the boot, warnings are logged.
 */
function checkTrustedProxiesConfig (list: unknown, hfsWorkers: unknown): { problems: ConfigProblem[], warnings: string[] } {
  const problems: ConfigProblem[] = [];
  const warnings: string[] = [];
  const path = ['http', 'trustedProxies'];
  if (list == null) return { problems, warnings };
  if (!Array.isArray(list)) {
    problems.push({ message: 'http.trustedProxies must be a list of IPs, CIDRs or the names loopback / linklocal / uniquelocal', path });
    return { problems, warnings };
  }
  list.forEach((entry: unknown, i: number) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      problems.push({ message: `http.trustedProxies[${i}] must be a non-empty string`, path: [...path, i] });
      return;
    }
    const problem = trustedProxyEntryProblem(entry);
    if (problem != null) {
      problems.push({ message: `http.trustedProxies[${i}] '${entry}': ${problem}`, path: [...path, i] });
    }
  });
  if (problems.length === 0 && trustsEveryClient(proxyaddr.compile(list as string[]))) {
    problems.push({ message: 'http.trustedProxies ' + TRUSTS_EVERY_CLIENT, path });
  }
  if (problems.length === 0 && Number(hfsWorkers) > 0 && !proxyaddr.compile(list as string[])('127.0.0.1', 0)) {
    warnings.push('http.trustedProxies does not include loopback while HFS workers run: high-frequency ' +
      'series requests forwarded by the core itself will be recorded as coming from 127.0.0.1. ' +
      "Add 'loopback' to the list.");
  }
  return { problems, warnings };
}

/** `::ffff:203.0.113.7` -> `203.0.113.7`, so one client is recorded as one string. */
function normaliseIp (ip: string): string {
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

/** The /64 prefix of an IPv6 address, e.g. `2001:db8:1:2::/64`. */
function ipv6Prefix64 (ip: string): string {
  const address = ip.split('%')[0]; // drop a zone id
  const [head, tail] = address.split('::');
  const groupsOf = (part: string | undefined): string[] => (part == null || part === '') ? [] : part.split(':');
  const headGroups = groupsOf(head);
  const tailGroups = groupsOf(tail);
  // An embedded IPv4 address at the end stands for two groups.
  const size = (groups: string[]) => groups.reduce((n, g) => n + (g.includes('.') ? 2 : 1), 0);
  const fill = tail !== undefined ? Math.max(0, 8 - size(headGroups) - size(tailGroups)) : 0;
  const groups = [...headGroups, ...new Array(fill).fill('0'), ...tailGroups];
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

/**
 * The bucket a per-address limit counts a client address toward: an IPv4
 * address as is, an IPv6 address by its /64 (one subscriber's allocation, so
 * rotating addresses inside it buys no fresh budget).
 */
function addressBucket (ip: string): string {
  return isIP(ip) === 6 ? ipv6Prefix64(ip) : ip;
}

function peerAddress (req: RequestLike): string | null {
  return req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? null;
}

/**
 * The client address of `req` under the configured trusted proxies, or `null`
 * when the request carries no peer address (a closed socket).
 */
function clientIp (req: RequestLike): string | null {
  const peer = peerAddress(req);
  if (peer == null) return null;
  const resolved = proxyaddr(req, trustFn);
  // A trusted proxy that sends something which is not an address (operator
  // misconfiguration) must not put arbitrary text in the audit log.
  return normaliseIp(isIP(resolved) ? resolved : peer);
}

/**
 * The last entry of a forwarding header (`X-Forwarded-Host`,
 * `X-Forwarded-Proto`) as received from a trusted proxy: the one that proxy
 * wrote. A proxy that appends to the header (rather than overwriting it)
 * leaves the client's own value on the left, so the leftmost entry is
 * whatever the client sent. Same reading as the client address
 * (`X-Forwarded-For`, read from the right). Null when there is none.
 */
function lastForwardedValue (raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof v !== 'string') return null;
  const last = v.split(',').at(-1)!.trim();
  return last.length > 0 ? last : null;
}

export { configureTrustedProxies, trustedProxyFn, expressTrustProxy, currentTrustedProxies, trustedProxiesSummary, checkTrustedProxiesConfig, clientIp, normaliseIp, addressBucket, lastForwardedValue, DEFAULT_TRUSTED_PROXIES };
