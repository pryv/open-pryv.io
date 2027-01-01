/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';
import { SESSION_ONLY } from './common.ts';

/**
 * Route table entries of the script tokens, served by
 * `../system-admin-tokens.ts`. The mint is an administrator session's only
 * (never the admin key, under either scope); `adminTokens:write` is a step-up
 * permission, a platform-only write and the owner's. The list and the
 * revocation are break-glass: the incident path never depends on a sign-in.
 *
 * No entry of this list accepts a script token itself: the routes a token
 * reaches are listed with `WITH_TOKEN` (see `common.ts`), and a test pins them.
 */
export const TOKEN_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'POST', path: '/system/admin/tokens', methodId: 'system.adminTokens.create', rule: { auth: 'admin', permission: 'adminTokens:write', accepts: SESSION_ONLY } },
  { method: 'GET', path: '/system/admin/tokens', methodId: 'system.adminTokens.list', rule: { auth: 'admin', permission: 'adminTokens:read', breakGlass: true } },
  { method: 'DELETE', path: '/system/admin/tokens/:tokenId', methodId: 'system.adminTokens.delete', rule: { auth: 'admin', permission: 'adminTokens:write', breakGlass: true } }
] as SystemRouteEntry[]);
