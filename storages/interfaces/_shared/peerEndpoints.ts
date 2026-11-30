/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The peer endpoints of a consent (CMC) relationship access: the URLs, token
 * in their user part, at which this core calls the other account. They are a
 * server-only property of the access item, `peerEndpoints`, never part of
 * `clientData` and never returned by the API. At rest they are one value,
 * sealed with the access-token protection (`sealSecret`, bound to the user).
 * `clientData.cmc` keeps the same URLs without their user part: they still
 * name the endpoint (scheme, host, path).
 *
 * Accesses written by earlier versions kept the token-bearing URLs in
 * `clientData.cmc` itself; the helpers below move them out (conversion,
 * restore of an older backup) and back (rollback aid).
 */

import type { TokenProtection } from './tokenProtection.ts';
import { isSealedValue } from './tokenProtection.ts';

export type PeerEndpoints = { counterparty?: string; backChannel?: string };
export type PeerEndpointKind = keyof PeerEndpoints;

export const PEER_ENDPOINT_KINDS: readonly PeerEndpointKind[] = Object.freeze(['counterparty', 'backChannel']);

/** Where each endpoint is named in `clientData` (its token-less form, or the token-bearing form of an older write). */
export const PEER_ENDPOINT_CLIENT_DATA_PATHS: Readonly<Record<PeerEndpointKind, readonly string[]>> = Object.freeze({
  counterparty: Object.freeze(['cmc', 'counterparty', 'apiEndpoint']),
  backChannel: Object.freeze(['cmc', 'backChannelApiEndpoint'])
});

/** The sealing context of an access's peer endpoints. */
export function peerEndpointsContext (userId: string): string {
  return 'access-peer-endpoints:' + userId;
}

/** Whether `value` is a URL carrying a user part (a token, in a Pryv endpoint). */
export function hasUrlUserinfo (value: unknown): value is string {
  if (typeof value !== 'string' || !value.includes('@')) return false;
  try {
    const url = new URL(value);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
}

/** The URL without its user part (scheme, host, path, query kept); unchanged when it has none. */
export function withoutUserinfo (value: string): string {
  if (!hasUrlUserinfo(value)) return value;
  const url = new URL(value);
  url.username = '';
  url.password = '';
  return url.toString();
}

/** The known entries of a value, strings only (null when none). */
export function normalizedPeerEndpoints (value: unknown): PeerEndpoints | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: PeerEndpoints = {};
  for (const kind of PEER_ENDPOINT_KINDS) {
    const v = (value as Record<string, unknown>)[kind];
    if (typeof v === 'string' && v.length > 0) out[kind] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The stored form (one sealed value), null when there is nothing to store. */
export function sealPeerEndpoints (tp: TokenProtection, userId: string, value: unknown): string | null {
  const pe = normalizedPeerEndpoints(value);
  if (pe == null) return null;
  return tp.sealSecret(peerEndpointsContext(userId), JSON.stringify(pe));
}

/** The value of a stored form. Throws (`TokenUnreadableError` from the protection, or a plain error) when it does not open. */
export function openPeerEndpoints (tp: TokenProtection, userId: string, stored: unknown): PeerEndpoints | null {
  if (!isSealedValue(stored)) throw new Error('peer endpoints are not stored sealed');
  const clear = tp.openSecret(peerEndpointsContext(userId), stored);
  let value: unknown;
  try {
    value = JSON.parse(clear);
  } catch {
    // A fixed message: a parser error quotes the start of its input.
    throw new Error('peer endpoints: the opened value is not JSON');
  }
  return normalizedPeerEndpoints(value);
}

function valueAt (root: unknown, pathParts: readonly string[]): unknown {
  let v: unknown = root;
  for (const p of pathParts) {
    if (v == null || typeof v !== 'object' || Array.isArray(v)) return undefined;
    v = (v as Record<string, unknown>)[p];
  }
  return v;
}

/** A copy of `root` with `value` at `pathParts` (objects on the way copied, created when absent). */
function withValueAt (root: Record<string, unknown>, pathParts: readonly string[], value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = Object.assign({}, root);
  let cur = out;
  for (let i = 0; i < pathParts.length - 1; i++) {
    const p = pathParts[i];
    const next = cur[p];
    const copy: Record<string, unknown> = (next != null && typeof next === 'object' && !Array.isArray(next))
      ? Object.assign({}, next as Record<string, unknown>)
      : {};
    cur[p] = copy;
    cur = copy;
  }
  cur[pathParts[pathParts.length - 1]] = value;
  return out;
}

/** Whether `clientData` still holds a token-bearing endpoint at one of the two paths (a row not converted yet). */
export function hasClearPeerEndpoint (clientData: unknown): boolean {
  return PEER_ENDPOINT_KINDS.some((kind) => hasUrlUserinfo(valueAt(clientData, PEER_ENDPOINT_CLIENT_DATA_PATHS[kind])));
}

/**
 * Move the token-bearing endpoints still in `clientData` out: the result has
 * `clientData` with their token-less form, and `peerEndpoints` with them (over
 * `current`: the value found in `clientData` is the latest one written). Null
 * when `clientData` holds none. Never mutates its arguments.
 */
export function peerEndpointsMovedOut (clientData: unknown, current: unknown): { clientData: Record<string, unknown>; peerEndpoints: PeerEndpoints } | null {
  if (!hasClearPeerEndpoint(clientData)) return null;
  let cd = clientData as Record<string, unknown>;
  const pe: PeerEndpoints = Object.assign({}, normalizedPeerEndpoints(current) ?? {});
  for (const kind of PEER_ENDPOINT_KINDS) {
    const p = PEER_ENDPOINT_CLIENT_DATA_PATHS[kind];
    const v = valueAt(cd, p);
    if (!hasUrlUserinfo(v)) continue;
    pe[kind] = v;
    cd = withValueAt(cd, p, withoutUserinfo(v));
  }
  return { clientData: cd, peerEndpoints: pe };
}

/**
 * The rollback form: `clientData` with the endpoints of `peerEndpoints`
 * written back at their path (what a core of an earlier version reads).
 * Never mutates its arguments.
 */
export function peerEndpointsMovedBack (clientData: unknown, peerEndpoints: unknown): Record<string, unknown> | null | undefined {
  const pe = normalizedPeerEndpoints(peerEndpoints);
  if (pe == null) return clientData as Record<string, unknown> | null | undefined;
  let cd: Record<string, unknown> = (clientData != null && typeof clientData === 'object' && !Array.isArray(clientData))
    ? clientData as Record<string, unknown>
    : {};
  for (const kind of PEER_ENDPOINT_KINDS) {
    const v = pe[kind];
    if (v != null) cd = withValueAt(cd, PEER_ENDPOINT_CLIENT_DATA_PATHS[kind], v);
  }
  return cd;
}

/**
 * An item written from above the engine: token-bearing endpoints still in its
 * `clientData` (a writer of an earlier version, the restore of a backup taken
 * by one) moved to `peerEndpoints`, before its integrity is computed. Returns
 * the item itself when there is nothing to move.
 */
export function withPeerEndpointsMovedOut<T extends { clientData?: unknown; peerEndpoints?: unknown }> (item: T): T {
  if (item == null) return item;
  const moved = peerEndpointsMovedOut(item.clientData, item.peerEndpoints);
  if (moved == null) return item;
  return Object.assign({}, item, moved);
}

/** Accesses whose unreadable peer endpoints were logged by this process (once each, bounded). */
const unreadableLogged = new Set<string>();

/** Logs once per access (ids and reason only, never a value). */
export function logUnreadablePeerEndpointsOnce (logger: { error: (msg: string) => void }, userId: unknown, accessId: unknown, reason: string): void {
  const key = JSON.stringify([userId, accessId]);
  if (unreadableLogged.has(key)) return;
  if (unreadableLogged.size >= 10000) unreadableLogged.clear();
  unreadableLogged.add(key);
  logger.error('access ' + JSON.stringify(accessId) + ' of user ' + JSON.stringify(userId) +
    ': stored peer endpoints unreadable, returned without them (' + reason + ')');
}
