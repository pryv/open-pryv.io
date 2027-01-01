/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Administrator permissions: the names the server checks on every admin route
 * (`<capability>:<action>`), shared with the administration portal, which
 * gates its modules on the same names. A role is a bundle of these names
 * (see roles.ts); a route needs one of them (see the route table of the
 * api-server). Where a grant gives them: scopes.ts and roles.ts.
 *
 * The list is a public contract: a name is added, never renamed or reused
 * with another meaning.
 */

export const PERMISSIONS = Object.freeze([
  'setup:read',
  'setup:write',
  'roles:read',
  'roles:grant',
  'claimCodes:mint',
  'users:read',
  'users:write',
  'users:delete',
  'users:resetMfa',
  // Erase an account for good (its data, its trail where it is erased, its
  // platform rows), on its home core: owner only, a recent second factor
  // checked by the route's method (systemAdminErasure.ts).
  'users:erase',
  'invitations:read',
  'invitations:write',
  'cores:read',
  'cores:write',
  // Open or close a core to new accounts (its core-info row, kept over its
  // restarts): needed besides `cores:write`, platform-only, a recent second
  // factor checked by the method; a lockdown may refuse it on its own.
  'cores:availability',
  'config:read',
  'config:write',
  // The platform configuration keys marked `ownerOnly` (sign-in policy,
  // allow-lists, who administers the platform): owner only, platform-only,
  // checked by the write's method besides `config:write`.
  'config:security',
  // The rows of one core in the platform store (`core-config/<coreId>/<key>`,
  // per-core keys), written through that core: not platform-only, so a grant
  // scoped to the core (its hosting, zone or region) or a local grant gives it.
  'coreConfig:write',
  // The per-core keys marked `ownerOnly`: owner only, checked by the write's
  // method besides `coreConfig:write`; not platform-only either.
  'coreConfig:security',
  'configEffective:read',
  'certs:read',
  'certs:write',
  'dns:read',
  'dns:write',
  // The bare domain's records (MX, CAA, NS, SOA...) and moving a static entry
  // of the configuration files to the platform store: owner only, platform-only,
  // a recent second factor checked by the method.
  'dns:zone',
  'mail:read',
  'mail:write',
  'observability:read',
  'observability:write',
  'migrations:read',
  'integrity:read',
  'audit:read',
  'erasures:read',
  'extId:read',
  'extId:write',
  'extId:release',
  'autoDeletion:clear',
  'delegation:write',
  'oauthClients:read',
  'oauthClients:write',
  'oauthClients:review',
  'publishers:read',
  'publishers:review',
  'bootstrap:issue',
  'managedStorage:read',
  'managedStorage:write',
  'managedStorage:delete',
  // Script tokens (`Authorization: AdminToken ...`, tokens.ts): list them;
  // mint and revoke them (owner only, platform-only, a recent second factor).
  'adminTokens:read',
  'adminTokens:write'
] as const);

export type AdminPermission = typeof PERMISSIONS[number];

/**
 * Acts that need a recent second factor (the session's `mfaAt` within
 * `admin.session.stepUpMinutes`), whatever the role, checked by the /system
 * gate, which records a refusal in the platform trail with its subject (the
 * api-server's `onStepUpRefused`). Some acts check it in their method instead,
 * so that a refusal is recorded with its target too: `users:erase`
 * (`system.users.erase`), the observability and DNS record writes, and the
 * platform configuration keys marked so.
 */
export const STEP_UP_PERMISSIONS: ReadonlySet<AdminPermission> = new Set<AdminPermission>([
  'roles:grant',
  'claimCodes:mint',
  'users:delete',
  // a root access of an account's managed store; the purge of retained data
  'managedStorage:write',
  'managedStorage:delete',
  // a script token minted or revoked by a session
  'adminTokens:write'
]);

/**
 * Writes on platform-wide state: a grant gives them only at scope `platform`
 * (a grant scoped to a region, zone, hosting or core, and a local grant,
 * never do).
 */
export const PLATFORM_ONLY_WRITES: ReadonlySet<AdminPermission> = new Set<AdminPermission>([
  'roles:grant',
  'claimCodes:mint',
  'setup:write',
  'config:write',
  'config:security',
  'dns:write',
  'dns:zone',
  'mail:write',
  'observability:write',
  // Invitation tokens are platform-wide rows: a token registers on any core.
  'invitations:write',
  'extId:write',
  'cores:write',
  'cores:availability',
  'bootstrap:issue',
  'delegation:write',
  // Script tokens are platform-wide rows: a token is read on every core.
  'adminTokens:write'
]);

/**
 * Held by the `owner` role only. `users:erase` is not a platform-only write:
 * its object is one account, served on that account's home core only, so an
 * owner grant scoped to a core (or a local owner grant) gives it on that
 * core, as the registry-only `users:delete` of `support` is given. A core
 * withholds it with `admin.localPolicy.requireLocalScope`. `coreConfig:security`
 * likewise: its object is one core's rows, written through that core.
 */
export const OWNER_ONLY_PERMISSIONS: ReadonlySet<AdminPermission> = new Set<AdminPermission>([
  'claimCodes:mint',
  'roles:grant',
  'setup:write',
  'delegation:write',
  'bootstrap:issue',
  'users:erase',
  'dns:zone',
  'config:security',
  'coreConfig:security',
  'adminTokens:write'
]);

/**
 * What a script token may carry (tokens.ts), closed in code, never widened by
 * configuration: reads only, none of them a step-up, owner-only or
 * platform-only permission (a unit test pins it). A route a token reaches also
 * lists the kind `token` in its `accepts` (the route table, pinned by a test).
 */
export const TOKEN_PERMISSIONS: readonly AdminPermission[] = Object.freeze(['users:read', 'managedStorage:read'] as AdminPermission[]);

/**
 * OAuth client and publisher permissions: given by grants at scope
 * `platform` or `region:<r>` (any region the hierarchy knows: the method
 * checks the row's regions), never by narrower scopes.
 */
export const REGION_SCOPED_PERMISSIONS: ReadonlySet<AdminPermission> = new Set<AdminPermission>([
  'oauthClients:read',
  'oauthClients:write',
  'oauthClients:review',
  'publishers:read',
  'publishers:review'
]);

const KNOWN = new Set<string>(PERMISSIONS);

export function isPermission (name: unknown): name is AdminPermission {
  return typeof name === 'string' && KNOWN.has(name);
}

/** The capability part of a permission name (`users` for `users:read`). */
export function capabilityOf (permission: AdminPermission): string {
  return permission.slice(0, permission.indexOf(':'));
}
