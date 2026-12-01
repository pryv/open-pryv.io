/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entry of account erasure by an administrator, served by
 * `../system-admin-erasure.ts`.
 *
 * Not break-glass: under `auth.adminAccessKeyScope: break-glass` the admin
 * key does not erase accounts (as on `DELETE /users/:username`). `users:erase`
 * is held by the `owner` role only; its method asks for a recent second
 * factor, whatever the role. The lockdown step binds it as any write of the
 * `users` capability.
 */
export const ACCOUNT_ERASURE_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'POST', path: '/system/admin/users/erase', methodId: 'system.users.erase', rule: { auth: 'admin', permission: 'users:erase' } }
] as SystemRouteEntry[]);
