/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { SystemRouteEntry } from './common.ts';

/**
 * Route table entries of the platform-wide configuration held in the
 * platform store, served by `../system-admin-config.ts`, and the restart of
 * this core's workers that applies a key read at boot, and the availability
 * of a core to new accounts (`cores:write`: the lockdown of `cores` refuses
 * them; the methods ask a recent second factor).
 * And the rows of one core (`../system-admin-core-config.ts`).
 * None is break-glass. `history` is listed before `:key` (first match wins).
 */
export const PLATFORM_CONFIG_ROUTES: readonly SystemRouteEntry[] = Object.freeze([
  { method: 'GET', path: '/system/admin/platform-config', methodId: 'system.platformConfig.list', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'GET', path: '/system/admin/platform-config/history', methodId: 'system.platformConfig.history', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'GET', path: '/system/admin/platform-config/:key', methodId: 'system.platformConfig.get', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'GET', path: '/system/admin/core/restart-workers', methodId: 'system.coreWorkers.get', rule: { auth: 'admin', permission: 'cores:read' } },
  { method: 'POST', path: '/system/admin/core/restart-workers', methodId: 'system.coreWorkers.restart', rule: { auth: 'admin', permission: 'cores:write' } },
  { method: 'PUT', path: '/system/admin/cores/:coreId/availability', methodId: 'system.cores.setAvailability', rule: { auth: 'admin', permission: 'cores:write' } },
  { method: 'POST', path: '/system/admin/platform-config/seed', methodId: 'system.platformConfig.seed', rule: { auth: 'admin', permission: 'config:write' } },
  { method: 'PUT', path: '/system/admin/platform-config/:key', methodId: 'system.platformConfig.set', rule: { auth: 'admin', permission: 'config:write' } },
  { method: 'DELETE', path: '/system/admin/platform-config/:key', methodId: 'system.platformConfig.delete', rule: { auth: 'admin', permission: 'config:write' } },
  // The rows of one core (`../system-admin-core-config.ts`): written with `coreConfig:write` (not platform-only).
  { method: 'GET', path: '/system/admin/core-config/:coreId', methodId: 'system.coreConfig.list', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'GET', path: '/system/admin/core-config/:coreId/history', methodId: 'system.coreConfig.history', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'GET', path: '/system/admin/core-config/:coreId/:key', methodId: 'system.coreConfig.get', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'POST', path: '/system/admin/core-config/:coreId/seed', methodId: 'system.coreConfig.seed', rule: { auth: 'admin', permission: 'coreConfig:write' } },
  { method: 'PUT', path: '/system/admin/core-config/:coreId/:key', methodId: 'system.coreConfig.set', rule: { auth: 'admin', permission: 'coreConfig:write' } },
  { method: 'DELETE', path: '/system/admin/core-config/:coreId/:key', methodId: 'system.coreConfig.delete', rule: { auth: 'admin', permission: 'coreConfig:write' } },
  // The third-party sign-in providers of one core, one at a time (a sealed row of that core; the methods ask `coreConfig:security`).
  { method: 'GET', path: '/system/admin/sso/:coreId/providers', methodId: 'system.ssoProviders.get', rule: { auth: 'admin', permission: 'config:read' } },
  { method: 'PUT', path: '/system/admin/sso/:coreId/providers/:id', methodId: 'system.ssoProviders.set', rule: { auth: 'admin', permission: 'coreConfig:write' } },
  { method: 'DELETE', path: '/system/admin/sso/:coreId/providers/:id', methodId: 'system.ssoProviders.delete', rule: { auth: 'admin', permission: 'coreConfig:write' } }
] as SystemRouteEntry[]);
