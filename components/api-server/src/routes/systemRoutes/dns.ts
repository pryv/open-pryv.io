/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the DNS records reached with an administrator
 * session (`dns:read`, `dns:write`), served by `../system-admin-ops.ts`.
 * `/reg/records` keeps the admin key and is not listed here. None is
 * break-glass. `dns:write` is a platform-only write; the method also asks a
 * recent second factor (a record can take a name of the platform's domain).
 */
export const DNS_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/dns/records', methodId: 'system.dnsRecords.list', rule: { auth: 'admin', permission: 'dns:read' } },
  { method: 'POST', path: '/system/admin/dns/records', methodId: 'system.dnsRecords.set', rule: { auth: 'admin', permission: 'dns:write' } },
  { method: 'DELETE', path: '/system/admin/dns/records/:subdomain', methodId: 'system.dnsRecords.delete', rule: { auth: 'admin', permission: 'dns:write' } }
] as SystemRouteEntry[]);
