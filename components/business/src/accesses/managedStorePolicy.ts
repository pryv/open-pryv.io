/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getConfigSync, getLogger } from '@pryv/boiler';
import type { PermissionLevel } from '../types/public.ts';
import { canonicalStreamId, parseStoreIdAndStoreItemId } from 'mall/src/helpers/storeDataUtils.ts';
import { PERMISSION_LEVEL_VALUES } from './permissionSet.ts';

/**
 * The managed store: a per-account store the platform owner controls, id
 * `_managed`, stream ids `:_managed:<id>`, root `:_managed:`.
 *
 * Rights on it come from two sources only:
 *   - platform accesses: accesses of the account carrying the server-owned
 *     marker `clientData.managedStorage` (`{ role: 'root' }` on an app
 *     access, `{ role: 'child', rootId }` on a shared one), which hold their
 *     stored permissions there;
 *   - the user policy: the platform-wide setting
 *     `managedStorage.userAccess.permissions` (stream permissions of the
 *     store, Access-permission format), which gives the personal access its
 *     level and caps every other access of the account.
 *
 * This module answers three questions: whether a stream id routes to the
 * store (`isManagedStream`, judged on the canonical id), whether an access
 * is a platform access (`isPlatformAccess`), and which level the user policy
 * gives on a stream (`userPolicyLevel`: the stream's own entry, else its
 * nearest ancestor's, else the store root entry). A policy that fails
 * validation reads as empty (fail closed), and so does any policy while
 * `managedStorage.active` is not true.
 */

export const MANAGED_STORE_ID = '_managed';
export const MANAGED_STORE_ROOT = ':' + MANAGED_STORE_ID + ':';
/** Most entries the user policy may hold. */
export const MAX_POLICY_ENTRIES = 100;
/** Configuration paths read (boiler form). */
export const POLICY_CONFIG_PATH = 'managedStorage:userAccess:permissions';
export const ACTIVE_CONFIG_PATH = 'managedStorage:active';

type MarkerRole = 'root' | 'child';
type AccessLike = { type?: unknown; clientData?: unknown; createdBy?: unknown } | null | undefined;
/** In-store parent id of an in-store stream id (null at the store root or when unknown). */
export type ParentIdOf = (inStoreStreamId: string) => Promise<string | null | undefined>;
export type PolicyEntry = { streamId: string; level: PermissionLevel };
type Policy = { entries: ReadonlyMap<string, PermissionLevel>; revision: number };
type PolicySource = { active: unknown; permissions: unknown };

const LEVELS = new Set<string>(PERMISSION_LEVEL_VALUES);
const WITHHOLDING_LEVELS = new Set<string>(['none', 'create-only']);

// ------------------------------------------------------------------ ids

/** Whether the id, in any store-prefixed spelling, routes to the managed store. */
export function isManagedStream (streamId: unknown): boolean {
  if (typeof streamId !== 'string' || !streamId.startsWith(':')) return false;
  return parseStoreIdAndStoreItemId(canonicalStreamId(streamId))[0] === MANAGED_STORE_ID;
}

/**
 * The in-store id of a managed stream id (`*` for the store root), or null
 * when the id does not route to the managed store.
 */
export function managedInStoreId (streamId: unknown): string | null {
  if (!isManagedStream(streamId)) return null;
  return parseStoreIdAndStoreItemId(canonicalStreamId(streamId as string))[1];
}

// ------------------------------------------------------------------ marker

/**
 * The platform-access role an access carries, or null. Read from the
 * server-owned marker only, and only in the shape the server writes: a root
 * is an `app` access, a child a `shared` access naming its root. Any other
 * shape (a personal access, a malformed marker) is not a platform access.
 */
export function platformAccessRole (access: AccessLike): MarkerRole | null {
  if (access == null || typeof access !== 'object') return null;
  const clientData = (access as { clientData?: unknown }).clientData;
  if (clientData == null || typeof clientData !== 'object' || Array.isArray(clientData)) return null;
  if (!Object.prototype.hasOwnProperty.call(clientData, 'managedStorage')) return null;
  const marker = (clientData as Record<string, unknown>).managedStorage;
  if (marker == null || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const { role, rootId } = marker as { role?: unknown; rootId?: unknown };
  if (role === 'root' && access.type === 'app') return 'root';
  // A child is created by its root (`accesses.create` authenticated by it):
  // a marker naming a root that did not create the access is not one.
  if (role === 'child' && access.type === 'shared' && typeof rootId === 'string' && rootId.length > 0 &&
      creatorBase(access.createdBy) === rootId) return 'child';
  return null;
}

/** The base id of the access that created one (`createdBy`: `<id>`, `<id> <callerId>`, `<id>:<serial>`), or null. */
function creatorBase (createdBy: unknown): string | null {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return null;
  const first = createdBy.split(' ')[0];
  const colon = first.indexOf(':');
  return colon === -1 ? first : first.slice(0, colon);
}

/** Whether the access is a platform access (root or child). */
export function isPlatformAccess (access: AccessLike): boolean {
  return platformAccessRole(access) != null;
}

// ------------------------------------------------------------------ policy

/**
 * Problems of a user-policy value (empty: valid). Absent (null) is valid and
 * gives nothing. Each entry is `{ streamId, level }` and nothing else, its
 * stream id routes to the managed store, its level is a standard one, and no
 * two entries name the same stream (in any spelling).
 */
export function policyProblems (value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) return ['not a list'];
  if (value.length > MAX_POLICY_ENTRIES) return [`${value.length} entries: at most ${MAX_POLICY_ENTRIES}`];
  const problems: string[] = [];
  const seen = new Set<string>();
  value.forEach((entry: unknown, i: number) => {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`[${i}] is not a stream permission`);
      return;
    }
    const keys = Object.keys(entry);
    if (keys.some((k) => k !== 'streamId' && k !== 'level')) {
      problems.push(`[${i}] holds other properties than streamId and level`);
      return;
    }
    const { streamId, level } = entry as { streamId?: unknown; level?: unknown };
    const inStoreId = managedInStoreId(streamId);
    if (inStoreId == null) {
      problems.push(`[${i}] streamId is not a stream of the managed store (${MANAGED_STORE_ROOT}...)`);
      return;
    }
    if (typeof level !== 'string' || !LEVELS.has(level)) {
      problems.push(`[${i}] level is not one of ${[...LEVELS].join(', ')}`);
      return;
    }
    if (seen.has(inStoreId)) {
      problems.push(`[${i}] names a stream another entry names`);
      return;
    }
    seen.add(inStoreId);
  });
  return problems;
}

/** The entries of a valid policy value, keyed by in-store id (`*`: the store root). */
function entriesOf (value: unknown): Map<string, PermissionLevel> {
  const out = new Map<string, PermissionLevel>();
  if (!Array.isArray(value)) return out;
  for (const entry of value as Array<{ streamId: string; level: PermissionLevel }>) {
    out.set(managedInStoreId(entry.streamId) as string, entry.level);
  }
  return out;
}

let sourceOverride: PolicySource | null = null;

/** Tests only: read the policy from these values instead of the configuration (null: the configuration). */
export function setPolicySourceForTests (source: PolicySource | null): void {
  sourceOverride = source;
}

function readSource (): PolicySource {
  if (sourceOverride != null) return sourceOverride;
  const config = getConfigSync();
  return { active: config.get(ACTIVE_CONFIG_PATH), permissions: config.get(POLICY_CONFIG_PATH) };
}

let current: Policy = { entries: new Map(), revision: 0 };
let lastActive: unknown = Symbol('unread');
let lastValue: unknown = Symbol('unread');
let lastKey: string | null = null;

/**
 * The user policy in force. Recomputed only when the configured value
 * changes (a platform-configuration reload replaces it); `revision` moves
 * each time the entries in force change.
 */
function currentPolicy (): Policy {
  const { active, permissions } = readSource();
  if (active === lastActive && permissions === lastValue) return current;
  lastActive = active;
  lastValue = permissions;
  let key: string;
  try {
    key = JSON.stringify([active === true, active === true ? permissions ?? null : null]);
  } catch {
    key = 'unserializable';
  }
  if (key === lastKey) return current;
  lastKey = key;
  let entries = new Map<string, PermissionLevel>();
  if (active === true) {
    const problems = policyProblems(permissions);
    if (problems.length === 0) {
      entries = entriesOf(permissions);
    } else {
      getLogger('managed-storage').warn(
        `[managed-storage-policy-invalid] ${POLICY_CONFIG_PATH.split(':').join('.')} is invalid (${problems.slice(0, 3).join('; ')}): the account holder gets no right on the managed store`);
    }
  }
  current = { entries, revision: current.revision + 1 };
  return current;
}

/** Changes each time the user policy in force changes (for caches of computed levels). */
export function policyRevision (): number {
  return currentPolicy().revision;
}

/** The entries of the user policy in force, with in-store ids (`*`: the store root). */
export function userPolicyEntries (): PolicyEntry[] {
  return [...currentPolicy().entries].map(([streamId, level]) => ({ streamId, level }));
}

/** Whether the user policy withholds reading somewhere (`none` or `create-only` entry). */
export function userPolicyWithholdsReading (): boolean {
  for (const level of currentPolicy().entries.values()) if (WITHHOLDING_LEVELS.has(level)) return true;
  return false;
}

/** The parent resolver of an account's managed streams, through the mall. */
function mallParentIdOf (userId: string): ParentIdOf {
  return async (inStoreStreamId: string) => {
    const { getMall } = await import('mall');
    const mall = await getMall();
    const stream = await mall.streams.getOneWithNoChildren(userId, inStoreStreamId, MANAGED_STORE_ID);
    return stream?.parentId ?? null;
  };
}

/**
 * The level the user policy gives the account holder on a stream: the
 * stream's own entry, else its nearest ancestor's, else the store root
 * entry; null when none applies or the id is not a managed stream.
 * `parentIdOf` resolves in-store parents (default: the account's streams).
 */
export async function userPolicyLevel (userId: string, fullStreamId: string, parentIdOf?: ParentIdOf): Promise<PermissionLevel | null> {
  const inStoreId = managedInStoreId(fullStreamId);
  if (inStoreId == null) return null;
  const { entries } = currentPolicy();
  if (entries.size === 0) return null;
  const resolveParent = parentIdOf ?? mallParentIdOf(userId);
  // a parent chain stored with a cycle must not hang the walk
  const visited = new Set<string>();
  let streamId: string | null = inStoreId === '*' ? null : inStoreId;
  while (streamId != null && !visited.has(streamId)) {
    visited.add(streamId);
    const level = entries.get(streamId);
    if (level !== undefined) return level;
    streamId = (await resolveParent(streamId)) ?? null;
  }
  return entries.get('*') ?? null;
}
