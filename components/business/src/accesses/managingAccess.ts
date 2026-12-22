/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import timestamp from 'unix-timestamp';
import { fromCallback } from 'utils';
import { getConfigSync } from '@pryv/boiler';
import cache from 'cache';
import AccessLogic from './AccessLogic.ts';
import { managingAccessBase, SYSTEM_CREATED_BY } from './refs.ts';
import { childClipEnforced } from './childClipConfig.ts';

/**
 * Which access a `shared` access is limited to when it is used: the single
 * place that answers it (`resolveManagingAccess`).
 *
 * A shared access created by an app access never reaches more than that app
 * access does now (`AccessLogic.attachManagingAccess`). One created through an
 * OAuth session is limited by the consent grant the session holds (the
 * session itself is retired at each refresh, and what it created must survive
 * it). Personal accesses, app accesses and accesses the platform minted
 * (`createdBy: 'system'`) are never limited this way.
 */

type AccessLogicInstance = AccessLogic;

/** Most managing accesses followed from one access (a loop is refused before that). */
const MAX_DEPTH = 3;

/**
 * - `none`: not limited (not a shared access, minted by the platform, or no
 *   readable creator reference);
 * - `personal`: created by a personal access (live or deleted): not limited;
 * - `managed`: limited to `manager`;
 * - `expired`: the managing access has expired: refused;
 * - `orphan`: the managing access was deleted (it was no personal access), or
 *   the chain of managing accesses loops or is too long: refused;
 * - `absent`: the creator left no row and no deletion record: not limited.
 */
export type ManagingResolution =
  | { kind: 'none' | 'personal' | 'expired' | 'orphan' | 'absent' }
  | { kind: 'managed'; manager: AccessLogicInstance };

type NodeCallback<T = unknown> = (err: unknown, value?: T) => void;
type AccessRow = { id?: unknown; type?: unknown; createdBy?: unknown; expires?: unknown; clientData?: unknown };
export type ManagingAccessStorage = {
  accesses: {
    findOne: (user: { id: string | undefined | null; username: string }, query: Record<string, unknown>, opts: unknown, cb: NodeCallback) => void;
    findDeletionRecords: (user: { id: string | undefined | null; username: string }, query: Record<string, unknown>, opts: unknown, cb: NodeCallback) => void;
  };
};
export type ResolveOptions = {
  storage: ManagingAccessStorage;
  /** False to read the managing accesses from storage, never from the access cache. */
  useCache: boolean;
};
type User = { id: string | undefined | null; username: string };
type Child = AccessRow & { _managingOutcome?: 'none' | 'personal' | 'absent' | 'orphan' };

/** Outcomes that cannot change for one access: remembered on it. */
const REMEMBERED = new Set(['none', 'personal', 'absent', 'orphan']);

/**
 * The access `child` is limited to, read as it is now (see the module
 * comment), with its manager's own limit attached when that one is shared
 * too. A storage failure rejects: the caller fails the request rather than
 * serve the access unlimited.
 */
export async function resolveManagingAccess (user: User, child: Child, options: ResolveOptions): Promise<ManagingResolution> {
  const remembered = child._managingOutcome;
  if (remembered != null) return { kind: remembered };
  const seen = new Set<string>();
  if (typeof child.id === 'string') seen.add(child.id);
  const resolution = await resolveFrom(user, child, options, seen, 0);
  if (REMEMBERED.has(resolution.kind)) child._managingOutcome = resolution.kind as Child['_managingOutcome'];
  return resolution;
}

/**
 * Whether `accesses.childClip` is `enforce` on this core, read now (the key
 * is live); false while the configuration is not loaded (unit contexts).
 */
export function childClipOn (): boolean {
  try {
    return childClipEnforced(getConfigSync());
  } catch {
    return false;
  }
}

/**
 * The resolution of `child`, applied to it: its managing access attached
 * (none when it is not limited), or null when it is refused (`expired`,
 * `orphan`). For the readers that load an access outside a method context
 * (webhook delivery, token exchange). `child` must be loaded.
 */
export async function attachResolvedManagingAccess (user: User, child: AccessLogicInstance & Child, options: ResolveOptions): Promise<AccessLogicInstance | null> {
  const resolution = await resolveManagingAccess(user, child, options);
  if (resolution.kind === 'expired' || resolution.kind === 'orphan') return null;
  child.attachManagingAccess(resolution.kind === 'managed' ? resolution.manager : null);
  return child;
}

/** The id of the access that manages `row`, or null when it names none. */
export function managingAccessIdOf (row: AccessRow): string | null {
  if (row?.type !== 'shared') return null;
  const createdBy = row.createdBy;
  if (typeof createdBy !== 'string' || createdBy === SYSTEM_CREATED_BY) return null;
  // Created through an OAuth session: the consent grant it was stamped with.
  const grantId = stampedGrantOf(row);
  if (grantId != null) return grantId;
  try {
    return managingAccessBase(createdBy);
  } catch {
    return null;
  }
}

/** The consent grant an access was stamped with (server-owned), or null. */
function stampedGrantOf (row: AccessRow): string | null {
  const clientData = row?.clientData as { oauth?: { dataGrantId?: unknown } } | null | undefined;
  const grantId = clientData?.oauth?.dataGrantId;
  return typeof grantId === 'string' && grantId.length > 0 ? grantId : null;
}

function hasExpired (row: AccessRow): boolean {
  return typeof row.expires === 'number' && timestamp.now() > row.expires;
}

async function resolveFrom (user: User, row: AccessRow, options: ResolveOptions, seen: Set<string>, depth: number): Promise<ManagingResolution> {
  const managerId = managingAccessIdOf(row);
  if (managerId == null) return { kind: 'none' };
  return await resolveId(user, managerId, options, seen, depth + 1);
}

async function resolveId (user: User, id: string, options: ResolveOptions, seen: Set<string>, depth: number): Promise<ManagingResolution> {
  // A loop or a chain longer than any the API writes: no reach.
  if (depth > MAX_DEPTH || seen.has(id)) return { kind: 'orphan' };
  seen.add(id);
  const manager = await readLive(user, id, options);
  if (manager == null) {
    const record = await readDeletionRecord(user, id, options.storage);
    if (record == null) return { kind: 'absent' };
    if (record.type === 'personal') return { kind: 'personal' };
    // A retired OAuth session: what it created belongs to its consent grant.
    const grantId = record.type === 'app' ? stampedGrantOf(record) : null;
    if (grantId != null && grantId !== id) return await resolveId(user, grantId, options, seen, depth + 1);
    return { kind: 'orphan' };
  }
  if (manager.type === 'personal') return { kind: 'personal' };
  if (manager.type === 'app') {
    // An OAuth session: its consent grant, whatever the session's own expiry.
    const grantId = stampedGrantOf(manager);
    if (grantId != null && grantId !== id) return await resolveId(user, grantId, options, seen, depth + 1);
    if (hasExpired(manager)) return { kind: 'expired' };
    await manager.loadPermissions();
    return { kind: 'managed', manager };
  }
  if (manager.type === 'shared') {
    // Not written by the API (a shared access creates nothing): limited in
    // turn by its own manager.
    if (hasExpired(manager)) return { kind: 'expired' };
    const upper = await resolveFrom(user, manager, options, seen, depth);
    if (upper.kind === 'expired' || upper.kind === 'orphan') return upper;
    await manager.loadPermissions();
    manager.attachManagingAccess(upper.kind === 'managed' ? upper.manager : null);
    return { kind: 'managed', manager };
  }
  return { kind: 'orphan' };
}

/**
 * The live access `id` as an AccessLogic: from the access cache unless
 * `useCache` is false, else from storage, put in the cache unless an
 * invalidation of the account's accesses landed during the read.
 */
async function readLive (user: User, id: string, options: ResolveOptions): Promise<AccessLogicInstance | null> {
  const userId = user.id as string;
  const cached = options.useCache ? cache.getAccessLogicForId(userId, id) : null;
  // The cache holds the AccessLogic objects the request paths put there.
  if (cached instanceof AccessLogic) return cached;
  const cacheEpoch = cache.getAccessLogicEpoch(userId);
  const row = await fromCallback((cb: NodeCallback) => options.storage.accesses.findOne(user, { id }, null, cb));
  if (!isRow(row)) return null;
  const logic = new AccessLogic(userId, row);
  // (A live row carries its token: deepMerge copies it onto the object.)
  cache.setAccessLogic(userId, logic as AccessLogic & { token: string }, cacheEpoch);
  return logic;
}

function isRow (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function readDeletionRecord (user: User, id: string, storage: ManagingAccessStorage): Promise<AccessRow | null> {
  const rows = await fromCallback((cb: NodeCallback) => storage.accesses.findDeletionRecords(user, { id }, {}, cb)) as Array<AccessRow | null> | null;
  return (rows ?? []).find((r) => r != null && r.id === id) ?? null;
}
