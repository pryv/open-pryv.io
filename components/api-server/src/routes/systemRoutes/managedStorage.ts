/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the managed store (platform-controlled per-account
 * streams and events), served by `../system-admin-managed-storage.ts`.
 * None is break-glass. `managedStorage:write` is a step-up permission; none
 * is a platform-only write (the data is per core: a core-scoped grant is
 * meaningful).
 *
 * Accounts: an account's status, its root access minted (or the existing one
 * answered) and deleted.
 */
export const MANAGED_STORAGE_ACCOUNT_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/managed-storage/accounts/:username', methodId: 'system.managedStorage.getAccount', rule: { auth: 'admin', permission: 'managedStorage:read' } },
  { method: 'POST', path: '/system/admin/managed-storage/accounts/:username/root', methodId: 'system.managedStorage.createRoot', rule: { auth: 'admin', permission: 'managedStorage:write' } },
  { method: 'DELETE', path: '/system/admin/managed-storage/accounts/:username/root', methodId: 'system.managedStorage.deleteRoot', rule: { auth: 'admin', permission: 'managedStorage:write' } }
] as SystemRouteEntry[]);

/** Every route of the managed store. */
export const MANAGED_STORAGE_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  ...MANAGED_STORAGE_ACCOUNT_ROUTES
]);
