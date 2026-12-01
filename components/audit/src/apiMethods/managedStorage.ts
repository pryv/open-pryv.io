/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the managed store's administration (an account's
 * status, its root access minted and deleted). Joined into the lists of
 * ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 *
 * Every call is recorded in the platform trail (the `admin-acts` group), the
 * status read included, done or refused, never with a token.
 *
 * `admin.cli.managedStorage.*`: the same acts done with `bin/admin.js`,
 * written by the tool itself in the platform trail with
 * `subject: { via: 'cli', osUser }`.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.managedStorage.rootCreated',
  'admin.cli.managedStorage.rootDeleted'
]);
export const all: readonly string[] = Object.freeze([
  'system.managedStorage.getAccount',
  'system.managedStorage.createRoot',
  'system.managedStorage.deleteRoot',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.managedStorage.getAccount',
  'system.managedStorage.createRoot',
  'system.managedStorage.deleteRoot',
  ...CLI_ACTS
]);
