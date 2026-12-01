/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method id of account erasure by an administrator (an administrator
 * session holding `users:erase`, or the admin key). Joined into the lists of
 * ../ApiMethods.ts:
 * - all: every id;
 * - notAudited: none (a dry run is recorded too);
 * - withoutUser: the call is recorded in the platform trail, done or refused,
 *   never in the erased account's trail (it goes with the account). The record
 *   names the account by its id and the keyed hash of its name, never the name.
 */
export const all: readonly string[] = Object.freeze([
  'system.users.erase'
]);
export const notAudited: readonly string[] = Object.freeze([]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.users.erase'
]);
