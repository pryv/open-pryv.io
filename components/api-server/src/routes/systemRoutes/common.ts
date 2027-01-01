/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { AdminRouteRule } from 'middleware/src/adminAuth.ts';

/**
 * What every list of the `/system` route table is made of (see
 * `../system-permissions.ts`, which joins the lists).
 */

export type SystemRouteEntry = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  /** The API method id, when the route has one. */
  methodId: string | null;
  rule: AdminRouteRule;
};

/** Subject kinds a route accepts (`rule.accepts`), when not the default key and session. */
export const SESSION_ONLY = ['session'] as const;
export const SETUP_ONLY = ['setup'] as const;
export const WITH_SETUP = ['key', 'session', 'setup'] as const;
/** Core-to-core routes: a signed call of another core, or the admin key (refused with `cluster.peerAuth: signed-only`). */
export const PEER_OR_KEY = ['peer', 'key'] as const;
/**
 * The reads a script token reaches (`Authorization: AdminToken ...`), besides
 * the admin key and a session. Its route must need a permission of
 * `TOKEN_PERMISSIONS` and be audited; a test pins the list of such routes, so
 * that widening it is a reviewed change.
 */
export const WITH_TOKEN = ['key', 'session', 'token'] as const;
