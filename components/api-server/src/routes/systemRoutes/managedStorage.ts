/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';
import { WITH_TOKEN } from './common.ts';

/**
 * Route table entries of the managed store (platform-controlled per-account
 * streams and events), served by `../system-admin-managed-storage.ts`.
 * None is break-glass. `managedStorage:write` is a step-up permission; none
 * is a platform-only write (the data is per core: a core-scoped grant is
 * meaningful).
 *
 * Accounts: an account's status (also a script token's), its root access
 * minted (or the existing one answered) and deleted. The root is never a
 * script token's: it answers a data-plane credential, behind a recent second
 * factor (over a shell: `bin/admin.js managed-storage root create`).
 */
export const MANAGED_STORAGE_ACCOUNT_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/managed-storage/accounts/:username', methodId: 'system.managedStorage.getAccount', rule: { auth: 'admin', permission: 'managedStorage:read', accepts: WITH_TOKEN } },
  { method: 'POST', path: '/system/admin/managed-storage/accounts/:username/root', methodId: 'system.managedStorage.createRoot', rule: { auth: 'admin', permission: 'managedStorage:write' } },
  { method: 'DELETE', path: '/system/admin/managed-storage/accounts/:username/root', methodId: 'system.managedStorage.deleteRoot', rule: { auth: 'admin', permission: 'managedStorage:write' } }
] as SystemRouteEntry[]);

/**
 * Retained data: the managed data of erased accounts, kept on the core that
 * held them (`managedStorage.onUserDelete: keep`). Listed, looked up (by id,
 * or by username through the erasure ledger's keyed hash), read (streams,
 * events) and purged. Read-only otherwise: retained data is never written
 * again. An id that is a live account of this core is none of these.
 */
export const MANAGED_STORAGE_RETAINED_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/managed-storage/retained', methodId: 'system.managedStorage.listRetained', rule: { auth: 'admin', permission: 'managedStorage:read' } },
  { method: 'POST', path: '/system/admin/managed-storage/retained/lookup', methodId: 'system.managedStorage.lookupRetained', rule: { auth: 'admin', permission: 'managedStorage:read' } },
  { method: 'GET', path: '/system/admin/managed-storage/retained/:userId/streams', methodId: 'system.managedStorage.getRetainedStreams', rule: { auth: 'admin', permission: 'managedStorage:read' } },
  { method: 'GET', path: '/system/admin/managed-storage/retained/:userId/events', methodId: 'system.managedStorage.getRetainedEvents', rule: { auth: 'admin', permission: 'managedStorage:read' } },
  { method: 'DELETE', path: '/system/admin/managed-storage/retained/:userId', methodId: 'system.managedStorage.deleteRetained', rule: { auth: 'admin', permission: 'managedStorage:delete' } }
] as SystemRouteEntry[]);

/** Every route of the managed store. */
export const MANAGED_STORAGE_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  ...MANAGED_STORAGE_ACCOUNT_ROUTES,
  ...MANAGED_STORAGE_RETAINED_ROUTES
]);
