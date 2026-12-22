/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the OpenID Connect signing keys of the platform (a
 * sealed platform row), served by `../system-admin-oauth-keys.ts`. The acts
 * need `config:write` here (the lockdown of `config` refuses them); the
 * methods also ask `config:security` and `oauthClients:write` at scope
 * platform, a recent second factor, and the lockdown of `oauthClients`. None
 * is break-glass.
 */
export const OAUTH_SIGNING_KEYS_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/oauth/signing-keys', methodId: 'system.oauthSigningKeys.get', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'POST', path: '/system/admin/oauth/signing-keys/generate', methodId: 'system.oauthSigningKeys.generate', rule: { auth: 'admin', permission: 'config:write' } },
  { method: 'POST', path: '/system/admin/oauth/signing-keys/promote', methodId: 'system.oauthSigningKeys.promote', rule: { auth: 'admin', permission: 'config:write' } },
  { method: 'POST', path: '/system/admin/oauth/signing-keys/retire', methodId: 'system.oauthSigningKeys.retire', rule: { auth: 'admin', permission: 'config:write' } }
] as SystemRouteEntry[]);
