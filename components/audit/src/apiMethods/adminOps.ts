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
 * done or refused, never with a token, a header or a record value (the bare
 * domain's records excepted: public data, recorded before and after).
 *
 * `admin.cli.dnsRecords.*`: the writes and removals of `bin/dns-records.js`
 * (run from a core's shell), one record per row, written by the tool itself
 * in the platform trail with `subject: { via: 'cli', osUser }`, recorded as
 * the routes record them, plus `force` on a write done with --force.
 * `admin.cli.cmc.peersAudited`: a run of `bin/admin.js cmc audit-peers` (which
 * reads every account's counterparties and may contact their platforms):
 * counts only, never a name or a host.
 * `admin.cli.delegation.delegatesAudited`: a run of `bin/admin.js delegation
 * audit-delegates` (which checks the delegate of every active delegation
 * relationship of this core's accounts, and with --apply retires the
 * credentials of those whose delegate is gone): counts only, never a name.
 * `admin.cli.users.listed`: a run of `bin/admin.js users list` (the accounts
 * of this core with their fields, as `GET /system/admin/users` lists them,
 * which is recorded too): the fields asked for, the output format and the
 * number of accounts printed, never a name nor an email.
 * `admin.cli.access.revoked`: one access of an account revoked with
 * `bin/admin.js accesses revoke` (the account by id, the access id, its type
 * and the ids deleted with it, never a token nor a name).
 * `admin.cli.keyRoot.change`: a step of a declared change of the key root
 * with `bin/keys.js change-root` (`step`: begin, finish or abort; `from` and
 * `to`: the check values of the two roots, never a key; the cores passed
 * with --ignore-core and `forced` when --force was given).
 * `admin.cli.keys.envelopesRekeyed`: a run of `bin/keys.js rekey-envelopes
 * run` or `forget` on this core (per purpose: the check values of the keys it
 * moved from and to, never a key; counts of rows sealed again, already under
 * the key in effect, left, opening under neither key, accepted unopened, and
 * for `forget` the rows accepted as lost; never an envelope nor an account id).
 * `admin.cli.observability.headersForced`: a `bin/observability.js set-header
 * --force` while a change of the key root is declared (a write refused
 * without it): the number of headers, never a name nor a value.
 * `admin.cli.certificates.delete`: the certificate rows (and with --account
 * the ACME account row) removed with `bin/certificates.js drop`, for a fresh
 * issuance: the row keys and their hostnames (public), never a key.
 * `admin.cli.certificates.revoke`: a run of `bin/certificates.js retire
 * --certificates` (former certificates revoked at the CA: per certificate
 * its serial, names, end of validity and outcome; the reason and the ACME
 * directory), never a key.
 * `admin.cli.certificates.deactivate`: a run of `bin/certificates.js retire
 * --account` (ACME accounts deactivated at the CA: per account its directory,
 * account URL and outcome), never a key.
 * `admin.cli.cores.removed`: a run of `bin/bootstrap.js remove-core` on the
 * CA holder (the core id; what each step did: the time of the deny, the
 * tokens revoked and closed, the Raft and platform-row outcome; the end and
 * fingerprints of the node certificates it still holds; never a token nor
 * an address).
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.cores.removed',
  'admin.cli.dnsRecords.set',
  'admin.cli.dnsRecords.delete',
  'admin.cli.cmc.peersAudited',
  'admin.cli.delegation.delegatesAudited',
  'admin.cli.users.listed',
  'admin.cli.access.revoked',
  'admin.cli.keyRoot.change',
  'admin.cli.keys.envelopesRekeyed',
  'admin.cli.observability.headersForced',
  'admin.cli.certificates.delete',
  'admin.cli.certificates.revoke',
  'admin.cli.certificates.deactivate'
]);
export const all: readonly string[] = Object.freeze([
  'system.invitations.list',
  'system.invitations.create',
  'system.invitations.delete',
  'system.observability.get',
  'system.observability.set',
  // the OTLP headers (write-only, bound to the stored endpoint): `{ headers: { before, after: { set, count, fingerprint } }, endpoint }`
  'system.observability.setHeaders',
  'system.observability.clearHeaders',
  'system.dnsRecords.list',
  'system.dnsRecords.set',
  'system.dnsRecords.delete',
  'system.dnsZone.get',
  'system.dnsZone.refresh',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.invitations.list',
  'system.observability.get',
  'system.dnsRecords.list',
  // what this core's DNS serves, after a reload for the refresh: reads
  'system.dnsZone.get',
  'system.dnsZone.refresh'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.invitations.create',
  'system.invitations.delete',
  'system.observability.set',
  'system.observability.setHeaders',
  'system.observability.clearHeaders',
  'system.dnsRecords.set',
  'system.dnsRecords.delete',
  ...CLI_ACTS
]);
