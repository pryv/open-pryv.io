/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the invitation tokens reached with an administrator
 * session (`invitations:read`, `invitations:write`), served by
 * `../system-admin-ops.ts`. The legacy `/reg/admin/invitations*` routes keep
 * the admin key and are not listed here. None is break-glass.
 */
export const INVITATION_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/invitations', methodId: 'system.invitations.list', rule: { auth: 'admin', permission: 'invitations:read' } },
  { method: 'POST', path: '/system/admin/invitations', methodId: 'system.invitations.create', rule: { auth: 'admin', permission: 'invitations:write' } },
  { method: 'DELETE', path: '/system/admin/invitations/:id', methodId: 'system.invitations.delete', rule: { auth: 'admin', permission: 'invitations:write' } }
] as SystemRouteEntry[]);
