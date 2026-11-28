/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the developer space: the OAuth applications an account
 * registers and its publisher row (account API, recorded in the account's
 * own trail, a delegate's act named by the delegation marker of its token).
 * Joined into the lists of ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 */
export const all: readonly string[] = Object.freeze([
  'oauthApps.list',
  'oauthApps.get',
  'oauthApps.create',
  'oauthApps.submit',
  'oauthApps.withdraw',
  'oauthApps.delete',
  'oauthApps.rotateSecret',
  'oauthApps.setTesters',
  'oauthPublisher.get',
  'oauthPublisher.request',
]);
export const notAudited: readonly string[] = Object.freeze([
  'oauthApps.list',
  'oauthApps.get',
  'oauthPublisher.get',
]);
export const withoutUser: readonly string[] = Object.freeze([]);
