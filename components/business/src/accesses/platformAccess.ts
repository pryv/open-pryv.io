/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Permission } from '../types/public.ts';
import { isManagedStream, isPlatformAccess, platformAccessRole, MANAGED_STORE_ROOT } from './managedStorePolicy.ts';
import { SYSTEM_CREATED_BY } from './refs.ts';

/**
 * Platform accesses: the accesses of an account that the platform owner
 * controls on its managed store (`:_managed:`). They are ordinary accesses
 * carrying the server-owned marker `clientData.managedStorage`:
 *   - the root, `{ role: 'root' }`, an `app` access minted by
 *     `POST /system/admin/managed-storage/accounts/:username/root`, named
 *     `platform:root`, holding `manage` on the store root;
 *   - its children, `{ role: 'child', rootId }`, `shared` accesses the root
 *     creates through the standard `accesses.create`.
 *
 * The marker is never taken from a request body: a body naming it is
 * refused, the server stamps it from the authenticated access, an update
 * keeps it. Names starting with `platform:` are the platform's: no other
 * creator may use one (so a refused name never tells whether a platform
 * access exists). A platform access holds stream permissions of the managed
 * store only, never webhooks, shared secrets nor an alias, and is invisible
 * to every other access of the account (the account holder included).
 */

export { isPlatformAccess, platformAccessRole };

/** The `clientData` key of the marker. */
export const MARKER_KEY = 'managedStorage';
/** The prefix of every platform access name. */
export const PLATFORM_NAME_PREFIX = 'platform:';
/** The stored name of the root. */
export const ROOT_NAME = PLATFORM_NAME_PREFIX + 'root';
/** The permissions of the root. */
export const ROOT_PERMISSIONS: ReadonlyArray<{ streamId: string; level: 'manage' }> = Object.freeze([
  Object.freeze({ streamId: MANAGED_STORE_ROOT, level: 'manage' as const })
]);

type AccessLike = { id?: unknown; type?: unknown; clientData?: unknown } | null | undefined;

/** Whether a `clientData` value (a request body's) names the marker key, whatever its value. */
export function namesMarker (clientData: unknown): boolean {
  return clientData != null && typeof clientData === 'object' && !Array.isArray(clientData) &&
    Object.prototype.hasOwnProperty.call(clientData, MARKER_KEY);
}

/** Whether a name is reserved to platform accesses (any letter case). */
export function isReservedName (name: unknown): boolean {
  return typeof name === 'string' && name.toLowerCase().startsWith(PLATFORM_NAME_PREFIX);
}

/**
 * The stored name of a platform access: the given name with the prefix,
 * added once; a prefix given in another letter case is written in lower
 * case (`Platform:x` -> `platform:x`), as `isReservedName` reads it.
 */
export function platformName (name: unknown): string {
  const base = typeof name === 'string' ? name : '';
  return isReservedName(base) ? PLATFORM_NAME_PREFIX + base.slice(PLATFORM_NAME_PREFIX.length) : PLATFORM_NAME_PREFIX + base;
}

/** The id of the root a platform access descends from (its own id for the root), or null. */
export function rootIdOf (access: AccessLike): string | null {
  const role = platformAccessRole(access as never);
  if (role === 'root') return typeof access?.id === 'string' ? access.id : null;
  if (role === 'child') {
    const marker = (access!.clientData as Record<string, { rootId?: unknown }>)[MARKER_KEY];
    return typeof marker?.rootId === 'string' ? marker.rootId : null;
  }
  return null;
}

/** The marker of a root. */
export function rootMarker (): { role: 'root' } {
  return { role: 'root' };
}

/** The marker of a child of the root `rootId`. */
export function childMarker (rootId: string): { role: 'child'; rootId: string } {
  return { role: 'child', rootId };
}

/** The stream ids of `permissions` outside the managed store (feature permissions are not judged). */
export function streamsOutsideManagedStore (permissions: readonly Permission[] | null | undefined): string[] {
  const out: string[] = [];
  for (const p of permissions ?? []) {
    if (p != null && 'streamId' in p && typeof p.streamId === 'string' && !isManagedStream(p.streamId)) out.push(p.streamId);
  }
  return out;
}

/** The row of a new root access (the storage adds the id and the integrity). */
export function newRootRow (token: string, now: number): Record<string, unknown> {
  return {
    type: 'app',
    name: ROOT_NAME,
    deviceName: null,
    token,
    permissions: ROOT_PERMISSIONS.map((p) => ({ ...p })),
    clientData: { [MARKER_KEY]: rootMarker() },
    created: now,
    createdBy: SYSTEM_CREATED_BY,
    modified: now,
    modifiedBy: SYSTEM_CREATED_BY
  };
}

/** The root among `accesses` (deleted rows and other accesses ignored), or null. */
export function findRoot<T extends { deleted?: unknown }> (accesses: readonly T[] | null | undefined): T | null {
  for (const a of accesses ?? []) {
    if (a != null && a.deleted == null && platformAccessRole(a as never) === 'root') return a;
  }
  return null;
}
