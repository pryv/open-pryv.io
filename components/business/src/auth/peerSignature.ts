/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import crypto from 'node:crypto';
import { isValidCoreId } from 'platform/src/coreIdentity.ts';

/**
 * The core-to-core credential: a signed call.
 *
 * With `cluster.peerKey` set (the same random key on every core) and
 * `cluster.peerAuth: signed` or `signed-only`, a core calling another core's
 * core-to-core routes sends
 *
 *   Authorization: CorePeer v1;from=<coreId>;to=<host>;ts=<ms>;bh=<hex>;sig=<hex>
 *
 * where `sig` is an HMAC-SHA256, keyed by `cluster.peerKey`, over the calling
 * core id, the destination host, the method, the path, the time and the SHA-256 of the
 * exact JSON body (the query string is not signed: a signed call carrying one
 * is refused). The key itself never travels: a wrong or planted core URL
 * receives one signature, bound to that host, route and body. There is no
 * nonce: a captured call is replayable for 60 s against the same core.
 *
 * The receiver checks the destination against its own configured URLs (never
 * the request's `Host` header), the time window, the signature and the body.
 * A shared key proves "a core of this platform", not which one: `from` is
 * informative (logs, audit records).
 *
 * `cluster.peerAuth` decides what this core sends, and whether it still
 * accepts the admin key from other cores:
 * - `adminKey` (default): sends the admin key, as earlier releases;
 * - `signed`: sends signed calls; still accepts the admin key;
 * - `signed-only`: sends signed calls; the admin key is refused on the
 *   core-to-core routes.
 * With `cluster.peerKey` set, every mode accepts signed calls.
 */

export const PEER_AUTH_SCHEME = 'CorePeer';
export const PEER_AUTH_MODES = ['adminKey', 'signed', 'signed-only'] as const;
export type PeerAuthMode = typeof PEER_AUTH_MODES[number];

/** Accepted distance between the signer's clock and the receiver's. */
export const PEER_MAX_SKEW_MS = 60_000;

const VERSION = 'v1';
const SIGNED_LABEL = 'core-peer-v1';
const HEADER_RE = /^CorePeer\s+(\S+)\s*$/i;
const HEX_64 = /^[0-9a-f]{64}$/;
/** Milliseconds as `String(ts)` writes them: no sign, no leading zero. */
const CANONICAL_TS = /^(0|[1-9][0-9]{0,15})$/;
const HEADER_FIELDS: ReadonlySet<string> = new Set(['from', 'to', 'ts', 'bh', 'sig']);

type ConfigReader = { get: (key: string) => unknown };

export type PeerAuthConfig = { mode: PeerAuthMode; key: string | null };

export type PeerRefusal = 'malformed' | 'expired' | 'other destination' | 'bad signature' | 'body mismatch' | 'no key configured';

function isMode (value: unknown): value is PeerAuthMode {
  return typeof value === 'string' && (PEER_AUTH_MODES as readonly string[]).includes(value);
}

/**
 * `cluster.peerAuth` and `cluster.peerKey` as this core uses them. A value the
 * boot checks refuse (an unknown mode) never reaches a running core; it reads
 * here as the default.
 */
export function readPeerAuth (config: ConfigReader): PeerAuthConfig {
  const rawMode = config.get('cluster:peerAuth');
  const rawKey = config.get('cluster:peerKey');
  return {
    mode: isMode(rawMode) ? rawMode : 'adminKey',
    key: typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : null
  };
}

/** Whether this core sends signed calls (`cluster.peerAuth` is `signed` or `signed-only`). */
export function sendsSignedCalls (config: ConfigReader): boolean {
  return readPeerAuth(config).mode !== 'adminKey';
}

/**
 * A warning when a node of a multi-core platform (`core:isSingleCore` false)
 * still authenticates its calls to other cores with the admin key
 * (`cluster.peerAuth: adminKey`, the default), which then travels to every
 * core URL a call targets. Null on a single core (no core-to-core calls) and
 * once the calls are signed.
 */
export function peerAuthAdminKeyWarning (config: ConfigReader): string | null {
  if (config.get('core:isSingleCore') !== false) return null;
  if (sendsSignedCalls(config)) return null;
  return 'core-to-core calls authenticate with the admin key (cluster.peerAuth: adminKey, the default): set cluster.peerKey ' +
    'and cluster.peerAuth on every core (INSTALL.md, "Turning on the cluster credentials") to stop sending it.';
}

/** The lowercase `host[:port]` of a URL, or null. */
export function hostOfUrl (url: unknown): string | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const host = new URL(url).host.toLowerCase();
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

function sha256Hex (text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function mac (key: string, parts: { from: string; to: string; method: string; path: string; ts: number; bh: string }): string {
  return crypto.createHmac('sha256', key)
    .update([SIGNED_LABEL, parts.from, parts.to, parts.method.toUpperCase(), parts.path, String(parts.ts), parts.bh].join('\n'))
    .digest('hex');
}

/**
 * The `Authorization` value of a call to `to` (`host[:port]`), `method path`
 * (no query), carrying `body` (the exact JSON sent).
 */
export function signPeerCall (params: { key: string; from: string; to: string; method: string; path: string; body: string; ts?: number }): string {
  const ts = params.ts ?? Date.now();
  const to = params.to.toLowerCase();
  const bh = sha256Hex(params.body);
  const sig = mac(params.key, { from: params.from, to, method: params.method, path: params.path, ts, bh });
  const fields: Record<string, string> = { from: params.from, to, ts: String(ts), bh, sig };
  return PEER_AUTH_SCHEME + ' ' + VERSION + ';' + Object.entries(fields).map(([k, v]) => k + '=' + encodeURIComponent(v)).join(';');
}

/** Whether an `Authorization` value uses the core-to-core scheme (it may still be malformed). */
export function isPeerAuthorization (header: unknown): header is string {
  return typeof header === 'string' && HEADER_RE.test(header);
}

function parseFields (header: unknown): Record<string, string> | null {
  if (typeof header !== 'string') return null;
  const m = HEADER_RE.exec(header);
  if (m == null) return null;
  const parts = m[1].split(';');
  if (parts.shift() !== VERSION) return null;
  const fields: Record<string, string> = {};
  for (const part of parts) {
    const at = part.indexOf('=');
    if (at <= 0) return null;
    const name = part.slice(0, at);
    // Only the five signed fields, each once: nothing unsigned rides along.
    if (!HEADER_FIELDS.has(name) || Object.prototype.hasOwnProperty.call(fields, name)) return null;
    try { fields[name] = decodeURIComponent(part.slice(at + 1)); } catch { return null; }
  }
  return fields;
}

/**
 * The calling core a header proves for this request, or why it is refused.
 * `ownHosts` are the hosts of this core's configured URLs; `body` is the
 * request body as JSON (`JSON.stringify(req.body ?? {})`). Never throws.
 */
export function verifyPeerCall (
  header: unknown,
  key: unknown,
  req: { method: string; path: string; ownHosts: Iterable<string>; body: string; now?: number }
): { from: string } | { refused: PeerRefusal } {
  if (typeof key !== 'string' || key.length === 0) return { refused: 'no key configured' };
  const fields = parseFields(header);
  if (fields == null) return { refused: 'malformed' };
  const { from, to, bh, sig } = fields;
  if (from == null || to == null || bh == null || sig == null || fields.ts == null) return { refused: 'malformed' };
  if (!isValidCoreId(from) || !CANONICAL_TS.test(fields.ts) || !HEX_64.test(bh) || !HEX_64.test(sig)) return { refused: 'malformed' };
  const ts = Number(fields.ts);
  const now = req.now ?? Date.now();
  if (Math.abs(now - ts) > PEER_MAX_SKEW_MS) return { refused: 'expired' };
  const hosts = new Set<string>();
  for (const h of req.ownHosts) if (typeof h === 'string' && h !== '') hosts.add(h.toLowerCase());
  if (!hosts.has(to)) return { refused: 'other destination' };
  const expected = Buffer.from(mac(key, { from, to, method: req.method, path: req.path, ts, bh }), 'hex');
  const given = Buffer.from(sig, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { refused: 'bad signature' };
  const actual = Buffer.from(sha256Hex(req.body), 'hex');
  if (!crypto.timingSafeEqual(actual, Buffer.from(bh, 'hex'))) return { refused: 'body mismatch' };
  return { from };
}

/**
 * The `Authorization` value of a call of this core to another core's
 * core-to-core route `method path` at `url` (the target core's base URL),
 * carrying `body` (the exact JSON sent): a signed call when
 * `cluster.peerAuth` is `signed` or `signed-only`, else the admin key. There
 * is no fallback from one to the other.
 */
export function peerCallAuthorization (
  config: ConfigReader,
  call: { url: string; method: string; path: string; body: string; from?: unknown }
): { authorization: string } | { failure: string } {
  const { mode, key } = readPeerAuth(config);
  if (mode !== 'adminKey') {
    if (key == null) return { failure: `cluster.peerAuth is "${mode}" but cluster.peerKey is not set` };
    const to = hostOfUrl(call.url);
    if (to == null) return { failure: 'the target core URL has no host' };
    const from = call.from ?? config.get('core:id');
    if (!isValidCoreId(from)) return { failure: 'core.id is not a valid core id: a signed core-to-core call names it' };
    return { authorization: signPeerCall({ key, from, to, method: call.method, path: call.path, body: call.body }) };
  }
  const adminKey = config.get('auth:adminAccessKey');
  if (typeof adminKey !== 'string' || adminKey.length === 0) {
    return { failure: 'no core-to-core credential is set (auth.adminAccessKey, or cluster.peerKey with cluster.peerAuth: signed)' };
  }
  return { authorization: adminKey };
}

/** What to add to a caller's log when another core refused one of its calls. */
export function peerRefusalHint (config: ConfigReader, status: number): string {
  if (status !== 404 || !sendsSignedCalls(config)) return '';
  return ' (the target core refused the call: check that cluster.peerKey is set and identical on both cores, and that their clocks agree)';
}

/** The key a cross-core registration forward is signed with: `cluster.peerKey` when signing is on, else the admin key. */
export function registrationForwardSigningKey (config: ConfigReader): string | null {
  const { mode, key } = readPeerAuth(config);
  if (mode !== 'adminKey') return key;
  const adminKey = config.get('auth:adminAccessKey');
  return typeof adminKey === 'string' && adminKey.length > 0 ? adminKey : null;
}

/**
 * The keys a received registration forward may be signed with, in order:
 * `cluster.peerKey` when set, then the admin key unless `cluster.peerAuth` is
 * `signed-only`.
 */
export function registrationForwardVerifyKeys (config: ConfigReader): string[] {
  const { mode, key } = readPeerAuth(config);
  const keys: string[] = [];
  if (key != null) keys.push(key);
  if (mode !== 'signed-only') {
    const adminKey = config.get('auth:adminAccessKey');
    if (typeof adminKey === 'string' && adminKey.length > 0) keys.push(adminKey);
  }
  return keys;
}

/** The secrets `cluster.peerKey` must not equal. */
const DISTINCT_SECRETS = ['auth.adminAccessKey', 'auth.keyRoot', 'auth.keyRootPrevious', 'auth.filesReadTokenSecret', 'storages.engines.rqlite.auth.password'];

/**
 * Why the `cluster.peerKey` / `cluster.peerAuth` pair cannot boot, if it
 * cannot (the strength of the key is checked with the other optional
 * secrets). `get` reads colon paths (`cluster:peerAuth`). A message never
 * carries a configured value.
 */
export function peerAuthConfigProblems (get: (path: string) => unknown): Array<{ message: string; path: string[] }> {
  const problems: Array<{ message: string; path: string[] }> = [];
  const mode = get('cluster:peerAuth');
  const key = get('cluster:peerKey');
  if (mode != null && !isMode(mode)) {
    // The kind of value only, never the value: a key written in place of the
    // mode would otherwise land in the boot log.
    problems.push({
      message: `cluster.peerAuth must be one of ${PEER_AUTH_MODES.join(', ')} (got ${kindOfValue(mode)})`,
      path: ['cluster', 'peerAuth']
    });
  }
  const keySet = typeof key === 'string' && key.length > 0;
  if ((mode === 'signed' || mode === 'signed-only') && !keySet) {
    problems.push({
      message: `cluster.peerAuth is "${mode}" but cluster.peerKey is not set: set the same random key on every core (openssl rand -base64 32)`,
      path: ['cluster', 'peerKey']
    });
  }
  // One leaked value must not open two doors.
  if (keySet) {
    for (const other of DISTINCT_SECRETS) {
      if (key === get(other.replace(/\./g, ':'))) {
        problems.push({ message: `cluster.peerKey must differ from ${other}`, path: ['cluster', 'peerKey'] });
      }
    }
  }
  return problems;
}

/** What kind of value `value` is (`a string`, `a number`, `an array`...), for a message that must not echo it. */
export function kindOfValue (value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return (type === 'object' || type === 'undefined' ? 'an ' : 'a ') + type;
}
