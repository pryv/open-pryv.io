/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the operations routes reached with an administrator
 * session (invitation tokens, observability settings, DNS records).
 * Joined into the lists of ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 *
 * The writes are recorded in the platform trail (the `admin-acts` group),
 * done or refused, never with a token, a header or a record value.
 */
export const all: readonly string[] = Object.freeze([
  'system.invitations.list',
  'system.invitations.create',
  'system.invitations.delete',
  'system.observability.get',
  'system.observability.set',
  'system.dnsRecords.list',
  'system.dnsRecords.set',
  'system.dnsRecords.delete'
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.invitations.list',
  'system.observability.get',
  'system.dnsRecords.list'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.invitations.create',
  'system.invitations.delete',
  'system.observability.set',
  'system.dnsRecords.set',
  'system.dnsRecords.delete'
]);
