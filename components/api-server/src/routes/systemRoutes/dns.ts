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
 * recent second factor (a record can take a name of the platform's domain),
 * and `dns:zone` (owner only, platform-only) for the bare domain's row and
 * for a static entry moved to the store. The zone and its refresh are reads.
 */
export const DNS_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/dns/records', methodId: 'system.dnsRecords.list', rule: { auth: 'admin', permission: 'dns:read' } },
  { method: 'POST', path: '/system/admin/dns/records', methodId: 'system.dnsRecords.set', rule: { auth: 'admin', permission: 'dns:write' } },
  { method: 'DELETE', path: '/system/admin/dns/records/:subdomain', methodId: 'system.dnsRecords.delete', rule: { auth: 'admin', permission: 'dns:write' } },
  { method: 'GET', path: '/system/admin/dns/zone', methodId: 'system.dnsZone.get', rule: { auth: 'admin', permission: 'dns:read' } },
  { method: 'POST', path: '/system/admin/dns/refresh', methodId: 'system.dnsZone.refresh', rule: { auth: 'admin', permission: 'dns:read' } }
] as SystemRouteEntry[]);
