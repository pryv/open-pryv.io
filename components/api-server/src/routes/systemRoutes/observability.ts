/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the observability settings reached with an
 * administrator session (`observability:read`, `observability:write`),
 * served by `../system-admin-ops.ts`. `bin/observability.js` stays the way
 * to set them from a shell (the OTLP headers too). None
 * is break-glass. `observability:write` is a platform-only write (a grant at
 * scope `platform` gives it); the method also asks a recent second factor.
 */
export const OBSERVABILITY_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/observability', methodId: 'system.observability.get', rule: { auth: 'admin', permission: 'observability:read' } },
  { method: 'PUT', path: '/system/admin/observability', methodId: 'system.observability.set', rule: { auth: 'admin', permission: 'observability:write' } },
  // The OTLP headers: write-only, bound to the stored endpoint; the methods also ask `config:security` (owner).
  { method: 'PUT', path: '/system/admin/observability/headers', methodId: 'system.observability.setHeaders', rule: { auth: 'admin', permission: 'observability:write' } },
  { method: 'DELETE', path: '/system/admin/observability/headers', methodId: 'system.observability.clearHeaders', rule: { auth: 'admin', permission: 'observability:write' } }
] as SystemRouteEntry[]);
