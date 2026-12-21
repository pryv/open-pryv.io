/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, group accounts: the bound of an access minted through a
 * patient's consent grant.
 *
 * The bound is the grant as it stands when the access is asked: the
 * data-stream permissions the patient's core reports for it (`GET
 * access-info`, authenticated by the grant itself). That set is the invite
 * as the patient accepted it, plus every scope change the patient applied
 * since, minus everything the patient withdrew: nothing kept on this core
 * (the invite, the scope-update notices) enters it.
 *
 * - No bound, no answer: a grant that cannot be read (unreachable, refused,
 *   gone, malformed answer) fails the call; nothing is cached, nothing falls
 *   back to local records.
 * - Exact stream ids (`:local:x` is `x`): an ask names a stream id the grant holds, at a level
 *   with no capability beyond it. A descendant of a granted stream is
 *   refused (this core does not hold the patient's stream tree).
 * - `none` entries are kept in the bound: they grant nothing, so an ask
 *   naming such a stream is refused and the defaults skip it.
 * - Never `*`, the store-root alias, a `:_cmc:` stream or a feature entry:
 *   dropped from the bound, refused in an ask. The entries the patient's
 *   core injects into every access (its own audit stream, the account
 *   streams lock) are dropped from the bound too.
 *
 * Nothing here knows of members, memberships or the ledger, so any mint
 * through a grant uses the same rule with its own asked set. The grant's
 * token never leaves `readGrantBound`; its answer is never stored or logged.
 */

import * as C from './constants.ts';
import * as outbound from './outbound.ts';
import { CmcErrorIds } from './errorIds.ts';
import { levelCapabilityExcess } from 'business/src/accesses/permissionSet.ts';
import { isInjectedPermission } from 'business/src/accesses/injectedPermissions.ts';
import { accessBaseId } from 'business/src/accesses/refs.ts';
import type { Permission, PermissionLevel } from 'business/src/types/public.ts';
import type { OutboundDeps } from './_types.ts';

type StreamPermissionLike = { streamId: string; level: string };

/** The grant as read: its data-stream permissions (no `*`, no root alias, no `:_cmc:`), `none` entries kept. */
type GrantBound = { accessId: string | null; type: string | null; expires: number | null; data: StreamPermissionLike[] };

type BoundFailure = { ok: false; reason: string; detail?: Record<string, unknown> };

/** The levels an ask may name, and a held entry must have to be asked: the positive ones this core knows. */
const POSITIVE_LEVELS: ReadonlySet<string> = new Set(['read', 'create-only', 'contribute', 'manage']);

/** A stream id as the permission walk reads it (`:local:x` is `x`). */
function canonicalId (streamId: string): string {
  return C.canonicalLocalStreamId(streamId) as string;
}

/**
 * True when a permission streamId resolves to a store root (`*`, or the local
 * store-prefix alias `:local:` which the permission walk treats as `*`).
 */
function resolvesToStoreRoot (streamId: unknown): boolean {
  if (streamId === '*') return true;
  const canonical = C.canonicalLocalStreamId(streamId);
  return canonical === '*' || canonical === '';
}

/** A stream id an access minted through a grant may name: a concrete data stream. */
function isDataStreamId (streamId: unknown): streamId is string {
  return typeof streamId === 'string' && !resolvesToStoreRoot(streamId) && !C.isCmcStreamId(streamId);
}

/**
 * Local, no network: every entry is a stream permission on a named data
 * stream at a positive level this core knows (`none` or an unknown level is
 * refused here, never left to the patient's core). Absent or empty: `null`
 * (the defaults); present but not a list: refused (an ask that meant to
 * narrow never gets the defaults). `*` would reach the patient's `:_cmc:` tree (the inbox holds
 * the patient's other grant tokens), and the channel streams are never
 * delegated.
 */
function screenAskedPermissions (asked: unknown): { ok: true; permissions: StreamPermissionLike[] | null } | BoundFailure {
  if (asked == null || (Array.isArray(asked) && asked.length === 0)) return { ok: true, permissions: null };
  if (!Array.isArray(asked)) return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { reason: 'permissions-not-a-list' } };
  const out: StreamPermissionLike[] = [];
  for (const p of asked) {
    const { streamId, level } = (p != null && typeof p === 'object' ? p : {}) as { streamId?: unknown; level?: unknown };
    if (!isDataStreamId(streamId) || typeof level !== 'string') {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { streamId } };
    }
    if (!POSITIVE_LEVELS.has(level)) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { streamId, level: level.slice(0, 32) } };
    }
    out.push({ streamId, level });
  }
  return { ok: true, permissions: out };
}

/**
 * The data-stream permissions of a grant's permission list, `none` entries
 * kept. The entries the patient's core injects into every access it loads
 * (the grant's own audit stream at `read`, the account-streams lock) are
 * not the patient's consent: dropped, or every member would read the
 * grant's audit trail.
 */
function dataPermissionsOf (permissions: unknown[], grantId: string): StreamPermissionLike[] | null {
  const out: StreamPermissionLike[] = [];
  const seen = new Set<string>();
  for (const p of permissions) {
    if (p == null || typeof p !== 'object') continue;
    if (isInjectedPermission(p as Permission, grantId)) continue;
    const { streamId, level } = p as { streamId?: unknown; level?: unknown };
    if (!isDataStreamId(streamId) || typeof level !== 'string') continue;
    // A grant holds one entry per stream: an answer naming one stream twice
    // (in any spelling) is not a grant's.
    const id = canonicalId(streamId);
    if (seen.has(id)) return null;
    seen.add(id);
    out.push({ streamId: id, level });
  }
  return out;
}

/** A peer's error id, kept only when it reads as one (it lands on a stream every member reads). */
const PEER_ERROR_ID_RE = /^[A-Za-z0-9-]{1,100}$/;

function peerErrorIdOf (body: unknown): string | undefined {
  const err = (body as { error?: { id?: unknown; data?: { id?: unknown } } } | null | undefined)?.error;
  const inner = err?.data?.id;
  const id = typeof inner === 'string' ? inner : err?.id;
  return typeof id === 'string' && PEER_ERROR_ID_RE.test(id) ? id : undefined;
}

/**
 * A failed read of the grant. Unlike a refused create, a 403 `forbidden`
 * here is not `not-subset`: the grant itself opens nothing (expired, or not
 * an access of that account).
 */
function readFailure (r: outbound.DeliverResult): BoundFailure {
  if (r.ok) throw new Error('not a failure');
  if (r.reason === 'http-4xx') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { peerErrorId: peerErrorIdOf(r.body), httpStatus: r.status } };
  }
  if (r.reason === 'refused') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE, detail: { reason: 'refused', kind: r.kind, host: r.host } };
  }
  const retryAfterMs = outbound.retryAfterOf(r);
  return {
    ok: false,
    reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE,
    detail: {
      ...(r.status > 0 ? { httpStatus: r.status } : {}),
      ...(retryAfterMs != null ? { retryAfterMs } : {}),
    },
  };
}

/** One `GET access-info` through the grant. Fail closed. */
async function readGrantBound (params: { grantApiEndpoint: string; deps: OutboundDeps }): Promise<{ ok: true; bound: GrantBound } | BoundFailure> {
  let r: outbound.DeliverResult;
  try {
    r = await outbound.requestPeer({ apiEndpoint: params.grantApiEndpoint, method: 'GET', path: 'access-info', deps: params.deps });
  } catch (_e) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE, detail: {} };
  }
  if (!r.ok) return readFailure(r);
  const body = r.body as { id?: unknown; type?: unknown; expires?: unknown; permissions?: unknown; clientData?: { cmc?: { role?: unknown } } } | null;
  // The answer must be a consent grant's: its id (without it the injected
  // audit entry cannot be told apart), a permission list, and the role the
  // patient's core stamps on every consent grant.
  if (body == null || typeof body !== 'object' || typeof body.id !== 'string' || body.id.length === 0 ||
      !Array.isArray(body.permissions) || body.clientData?.cmc?.role !== C.ROLE_COUNTERPARTY) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { httpStatus: r.status } };
  }
  const accessId = body.id;
  // The audit entry names the base id; `access-info` reports the wire id.
  const data = dataPermissionsOf(body.permissions, accessBaseId(accessId) ?? accessId);
  if (data == null) return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { httpStatus: r.status } };
  return {
    ok: true,
    bound: {
      accessId,
      type: typeof body.type === 'string' ? body.type : null,
      expires: typeof body.expires === 'number' ? body.expires : null,
      data,
    },
  };
}

/**
 * Pure: each asked entry names a stream id of the bound (in any spelling),
 * held at a positive level, at a positive level without capability excess.
 */
function withinBound (asked: StreamPermissionLike[], bound: GrantBound): { ok: true } | BoundFailure {
  for (const p of asked) {
    const id = canonicalId(p.streamId);
    const held = bound.data.find((o) => canonicalId(o.streamId) === id);
    if (held == null || !POSITIVE_LEVELS.has(held.level) || !POSITIVE_LEVELS.has(p.level) ||
        levelCapabilityExcess(p.level as PermissionLevel, held.level as PermissionLevel).length > 0) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { streamId: p.streamId, level: p.level } };
    }
  }
  return { ok: true };
}

/** Pure: `read` where the bound reads, `create-only` where it only creates, nothing for `none`. */
function defaultPermissionsOf (bound: GrantBound): StreamPermissionLike[] {
  const out: StreamPermissionLike[] = [];
  for (const p of bound.data) {
    const held = p.level as PermissionLevel;
    if (levelCapabilityExcess('read', held).length === 0) out.push({ streamId: p.streamId, level: 'read' });
    else if (levelCapabilityExcess('create-only', held).length === 0) out.push({ streamId: p.streamId, level: 'create-only' });
  }
  return out;
}

/**
 * The whole rule: read the grant, then either check `asked` against it or
 * derive the defaults. `asked == null` or empty means "the defaults". The
 * result's `permissions` are never wider than the grant as read, and are
 * exactly `asked` when given. `deps` carries the caller's deadline.
 */
async function memberMintBound (params: {
  grantApiEndpoint: string;
  asked: StreamPermissionLike[] | null;
  deps: OutboundDeps;
}): Promise<{ ok: true; permissions: StreamPermissionLike[]; bound: GrantBound } | BoundFailure> {
  const read = await readGrantBound({ grantApiEndpoint: params.grantApiEndpoint, deps: params.deps });
  if (!read.ok) return read;
  const { bound } = read;
  if (params.asked == null || params.asked.length === 0) {
    const permissions = defaultPermissionsOf(bound);
    if (permissions.length === 0) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { reason: 'grant-has-no-data-stream' } };
    }
    return { ok: true, permissions, bound };
  }
  const within = withinBound(params.asked, bound);
  if (!within.ok) return within;
  return { ok: true, permissions: params.asked.map((p) => ({ streamId: p.streamId, level: p.level })), bound };
}

export {
  memberMintBound,
  readGrantBound,
  withinBound,
  screenAskedPermissions,
  defaultPermissionsOf,
};
export type { StreamPermissionLike, GrantBound, BoundFailure };
