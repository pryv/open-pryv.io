/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the script tokens (`Authorization: AdminToken ...`).
 * Joined into the lists of ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 *
 * - `system.adminTokens.create` / `.delete`: the mint and the revocation (platform trail);
 *   `.list` is a read, not recorded.
 * - `admin.token.refused`: a known token refused by the /system gate (the
 *   answer is 404 whatever the reason), recorded with the token id, the
 *   method id of the route and the reason. An unknown token value is a log
 *   line only.
 * - `admin.cli.token.revoked`: `bin/admin.js tokens revoke`, written by the tool
 *   in the platform trail with `subject: { via: 'cli', osUser }`.
 * - `admin.token.created` / `admin.token.revoked`: rows of the holder's own
 *   trail (emitted directly when the holder is on the core where the act ran).
 *
 * A use of a token is recorded by the method of the route it calls (both
 * routes a token reaches are recorded), `subject.via: admin-token`.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.token.revoked'
]);
export const all: readonly string[] = Object.freeze([
  'system.adminTokens.create',
  'system.adminTokens.list',
  'system.adminTokens.delete',
  'admin.token.refused',
  'admin.token.created',
  'admin.token.revoked',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.adminTokens.list'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.adminTokens.create',
  'system.adminTokens.delete',
  'admin.token.refused',
  ...CLI_ACTS
]);
