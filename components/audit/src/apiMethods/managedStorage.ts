/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the managed store's administration (an account's
 * status, its root access minted and deleted; the retained data of erased
 * accounts listed, looked up, read and purged). Joined into the lists of
 * ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 *
 * Every call is recorded in the platform trail (the `admin-acts` group), the
 * reads included, done or refused, never with a token nor event content.
 *
 * `admin.cli.managedStorage.*`: the same acts done with `bin/admin.js`,
 * written by the tool itself in the platform trail with
 * `subject: { via: 'cli', osUser }`.
 *
 * `admin.managedStorage.retentionExpired`: retained data purged by the
 * retention pass (`managedStorage.retentionDays`), written by the server with
 * `subject: { via: 'system' }`, one record per erased account purged.
 *
 * `admin.managedStorage.orphanAdopted`: managed data of an id with no
 * account, retention record nor erasure in progress on the core, adopted
 * into retention by the sweep's orphan pass; written by the server with
 * `subject: { via: 'system' }`, one record per id adopted.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.managedStorage.rootCreated',
  'admin.cli.managedStorage.rootDeleted'
]);
export const SYSTEM_ACTS: readonly string[] = Object.freeze([
  'admin.managedStorage.retentionExpired',
  'admin.managedStorage.orphanAdopted'
]);
const ROUTE_METHODS: readonly string[] = Object.freeze([
  'system.managedStorage.getAccount',
  'system.managedStorage.createRoot',
  'system.managedStorage.deleteRoot',
  'system.managedStorage.listRetained',
  'system.managedStorage.lookupRetained',
  'system.managedStorage.getRetainedStreams',
  'system.managedStorage.getRetainedEvents',
  'system.managedStorage.deleteRetained'
]);
export const all: readonly string[] = Object.freeze([
  ...ROUTE_METHODS,
  ...CLI_ACTS,
  ...SYSTEM_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([]);
export const withoutUser: readonly string[] = Object.freeze([
  ...ROUTE_METHODS,
  ...CLI_ACTS,
  ...SYSTEM_ACTS
]);
