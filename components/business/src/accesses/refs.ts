/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Composite access references.
 *
 * Access versioning exposes references as `<base>` (no serial → original
 * / never-updated) or `<base>:<serial>` (numeric serial → that specific
 * contract version). Separator is `:`, URL-safe, never appearing inside
 * a cuid/cuid2 id so parsing is unambiguous.
 *
 * The composite form is only built/parsed at the wire seam; storage code
 * keeps `base` and `serial` in their own typed columns.
 */

export type AccessRef = { base: string, serial: number | null };

/**
 * Parse a wire-format reference into `{ base, serial }`. Accepts both
 * bare cuid (`"abc123"` → `{ base: 'abc123', serial: null }`) and
 * composite (`"abc123:3"` → `{ base: 'abc123', serial: 3 }`).
 *
 * Throws `Error` if the input is non-string or empty, if the base is empty,
 * or if the serial part is present but not a positive integer in plain
 * decimal digits. The split is at the first colon: every Pryv access id is
 * a cuid/cuid2 (`[a-z0-9]+`, no colons), so it is unambiguous in practice.
 */
export function parseAccessRef (ref: string): AccessRef {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new Error('parseAccessRef: expected a non-empty string, got ' + JSON.stringify(ref));
  }
  const colonIdx = ref.indexOf(':');
  if (colonIdx === -1) {
    return { base: ref, serial: null };
  }
  const base = ref.slice(0, colonIdx);
  const tail = ref.slice(colonIdx + 1);
  if (base.length === 0) {
    throw new Error('parseAccessRef: empty base in ' + JSON.stringify(ref));
  }
  // The form `serializeAccessRef` writes only: `Number` alone also reads ` 1`,
  // `1e0`, `0x1`, `1.0`.
  const serial = /^[1-9][0-9]*$/.test(tail) ? Number(tail) : NaN;
  if (!Number.isSafeInteger(serial)) {
    throw new Error('parseAccessRef: serial must be a positive integer, got ' + JSON.stringify(tail));
  }
  return { base, serial };
}

/**
 * The base id a reference names, whatever its serial, or null for a value that
 * is no access reference. For a reference received from a client or a peer
 * where the access itself is meant, not one of its versions.
 */
export function accessBaseId (ref: unknown): string | null {
  try {
    return parseAccessRef(ref as string).base;
  } catch {
    return null;
  }
}

/**
 * Base id of the access that created (manages) another one, from its
 * `createdBy`: an app access authenticated with a caller id
 * (`Authorization: <token> <callerId>`) is recorded as `<id> <callerId>`.
 */
export function managingAccessBase (createdBy: string): string {
  return parseAccessRef(createdBy.split(' ')[0]).base;
}

/**
 * The accesses a non-personal access manages, out of `accesses`: those whose
 * `createdBy` names it (bare id, `<id> <callerId>` or a composite ref), the
 * access itself excluded, and only the ones not yet expired (an expired one
 * opens nothing any more). Deleting a managing access takes these with it,
 * whichever path deletes it: an `app` access can only have been created by
 * the account owner and can only manage `shared` accesses, which manage
 * nothing, so one level is the whole chain.
 *
 * Not for a personal access: deleting one keeps the accesses it created
 * (the owner keeps the apps they granted while logged in).
 */
export function managedAccessesOf<T extends { id?: string; createdBy?: unknown; expires?: number | null }> (
  accesses: T[], managingId: string, now: number
): T[] {
  return accesses.filter((access) => access != null && access.id !== managingId &&
    isManagedBy(access, managingId) && !(access.expires != null && now > access.expires));
}

/**
 * Whether `access` was created by the access `managingId`, whatever form its
 * `createdBy` took (bare id, `<id> <callerId>`, composite ref). This is the
 * match to use wherever "the accesses an app created" are selected; an exact
 * match on the stored `createdBy` misses the ones created under a caller id.
 */
export function isManagedBy (access: { createdBy?: unknown }, managingId: string): boolean {
  if (typeof access?.createdBy !== 'string') return false;
  // Minted by the platform itself (consent grants, OAuth / SSO / MFA sessions,
  // delegation markers): managed by no access.
  if (access.createdBy === SYSTEM_CREATED_BY) return false;
  try {
    return managingAccessBase(access.createdBy) === managingId;
  } catch {
    return false; // malformed reference
  }
}

/** The `createdBy` of an access the platform minted (no creating access). */
export const SYSTEM_CREATED_BY = 'system';

/**
 * The id of the access that manages the shared access `row` (the one it is
 * limited to when it is used, `managingAccess.ts`), or null when it names
 * none: the consent grant it was stamped with when created through an OAuth
 * session, else its creator.
 */
export function managingAccessIdOf (row: { type?: unknown; createdBy?: unknown; clientData?: unknown }): string | null {
  if (row?.type !== 'shared') return null;
  const createdBy = row.createdBy;
  if (typeof createdBy !== 'string' || createdBy === SYSTEM_CREATED_BY) return null;
  const grantId = stampedGrantOf(row);
  if (grantId != null) return grantId;
  try {
    return managingAccessBase(createdBy);
  } catch {
    return null;
  }
}

/** The consent grant an access was stamped with (server-owned), or null. */
export function stampedGrantOf (row: unknown): string | null {
  const clientData = (row as { clientData?: unknown } | null | undefined)?.clientData as { oauth?: { dataGrantId?: unknown } } | null | undefined;
  const grantId = clientData?.oauth?.dataGrantId;
  return typeof grantId === 'string' && grantId.length > 0 ? grantId : null;
}

/**
 * Render an `{ base, serial }` pair back to the wire format. Bare cuid
 * when serial is null/undefined; `<base>:<serial>` otherwise.
 */
export function serializeAccessRef (ref: AccessRef): string {
  if (ref == null || typeof ref.base !== 'string' || ref.base.length === 0) {
    throw new Error('serializeAccessRef: ref.base must be a non-empty string');
  }
  if (ref.serial == null) return ref.base;
  if (!Number.isInteger(ref.serial) || ref.serial < 1) {
    throw new Error('serializeAccessRef: serial must be a positive integer, got ' + JSON.stringify(ref.serial));
  }
  return ref.base + ':' + ref.serial;
}

/**
 * `createdBy` / `modifiedBy` are stored either as the bare access id
 * (`<base>`) or as access-id-plus-caller (`<base> <callerId>`). The
 * space-separator survives the composite rewrite: splice the
 * `:<serial>` into the access-id part and keep the callerId tail.
 */
function composeStoredRef (storedRef: string | undefined | null, serial: number | null | undefined): string | undefined | null {
  if (storedRef == null) return storedRef;
  if (serial == null) return storedRef;
  const spaceIdx = storedRef.indexOf(' ');
  if (spaceIdx === -1) return storedRef + ':' + serial;
  return storedRef.slice(0, spaceIdx) + ':' + serial + storedRef.slice(spaceIdx);
}

type AccessRow = {
  id: string;
  serial?: number | null;
  createdBy?: string | null;
  createdBySerial?: number | null;
  modifiedBy?: string | null;
  modifiedBySerial?: number | null;
  headId?: string;
  [k: string]: unknown;
};
/**
 * Rewrite an access storage row into the wire-format access object.
 * Composes the composite `id` / `createdBy` / `modifiedBy` when a
 * corresponding serial is set, and strips the internal `serial`,
 * `*BySerial` and `headId` fields (and the server-only `peerEndpoints`) so
 * the response stays inside the API schema's `additionalProperties: false`
 * whitelist. Pass `historyOfBase` when surfacing a history row: the wire
 * `id` then encodes the FROZEN serial of that row (e.g. `<base>:2`) rather
 * than the storage's fresh history-row id.
 */
export function composeWireAccess (row: AccessRow, historyOfBase?: string): Record<string, unknown> {
  if (row == null) return row;
  const out = Object.assign({}, row);
  const baseId = historyOfBase != null ? historyOfBase : row.id;
  out.id = serializeAccessRef({ base: baseId, serial: row.serial ?? null });
  if (row.createdBy != null) {
    out.createdBy = composeStoredRef(row.createdBy, row.createdBySerial ?? null);
  }
  if (row.modifiedBy != null) {
    out.modifiedBy = composeStoredRef(row.modifiedBy, row.modifiedBySerial ?? null);
  }
  delete out.serial;
  delete out.createdBySerial;
  delete out.modifiedBySerial;
  delete out.headId;
  // Server-only: the token-bearing endpoints a consent relationship calls the
  // other account with are never returned.
  delete out.peerEndpoints;
  return out;
}
