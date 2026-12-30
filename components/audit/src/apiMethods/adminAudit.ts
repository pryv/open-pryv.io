/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the administration audit trail and the administration acts without an API method.
 * Joined into the lists of ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 */
export const all: readonly string[] = Object.freeze([
  // The read of the platform trail (GET /system/admin/audit).
  'system.audit.get',
  // The record of those reads: the first of a subject (an administrator
  // session, the admin key, the setup session) and filter set in an hour on
  // this core, written by the method.
  'system.audit.read',
  // The removal of the oldest records of the trail past
  // `audit.platformTrail.retentionDays`, written by the server's pass
  // (`subject: { via: 'system' }`, `trigger: 'pass'`) or by `bin/admin.js
  // audit prune` (`subject: { via: 'cli', osUser }`, `trigger: 'cli'`) BEFORE
  // the records go: what is removed (cut-off, count, first and last record),
  // never a removal unrecorded.
  'admin.platformTrail.pruned',
  // A pass of the retention of the accounts' trails of this core
  // (`audit.accountTrails.retentionDays`), or a run of it by hand, that
  // removed records: counts only, no account id (each account's trail holds
  // the record of its own cut, `account.auditPruned`). A report written
  // after the removals, never a gate.
  'admin.accountTrails.pruned',
  // A pass of the retention of the event deletion records of this core
  // (`versioning.deletionRecords.retentionDays`) that removed records,
  // written by the server (`subject: { via: 'system' }`) after the removals:
  // counts only (records, version rows, accounts, the retention), no account
  // nor event id.
  'admin.eventDeletionRecords.pruned',
  // An export of the trail by `bin/admin.js audit export`, written by the tool
  // (`subject: { via: 'cli', osUser }`): the range, the count and the SHA-256
  // of the file, never its path.
  'admin.cli.trail.exported',
  // /system routes served by an Express handler, each recorded through
  // recordAdminAct (api-server methods/helpers/adminAudit.ts).
  'system.certs.list',
  'system.certs.renew',
  'system.mailTemplates.list',
  'system.mailTemplates.get',
  'system.mailTemplates.set',
  'system.mailTemplates.delete',
  // the dry run of a set (`validateOnly: true`): nothing written, not recorded
  'system.mailTemplates.validate',
  'system.mail.sendTest',
  'system.users.validate',
  'system.users.update',
  'system.users.delete',
  'system.delegation.invite',
  'system.delegation.createAccount',
  'system.cores.ack',
  // A join by certificate request accepted (the core id only; a refusal is a log line).
  'system.cores.join',
  // A node certificate renewal accepted (the core id and the fingerprints; a refusal is a log line).
  'system.cores.cert',
  // Writes with the admin key outside /system (legacy register routes and
  // DNS records), recorded the same way.
  'system.reg.servers.rename',
  'system.reg.invitations.create',
  'system.reg.records.set',
  'system.reg.records.delete',
  // Reads of account data with the admin key under /reg (an account's
  // details, the names of a core's accounts), recorded in the platform trail
  // as system.getUserInfo is.
  'system.reg.users.get',
  'system.reg.servers.users.list',
  // The read of the invitation tokens with the admin key under /reg: how many
  // were listed, never a token.
  'system.reg.invitations.list',
  // An administration act, in the acting administrator's own trail (an
  // administrator session whose account is on this core).
  'admin.act',
  // An administrator read the account's data (system.getUserInfo,
  // system.getAccess, system.reg.users.get), in the account's own trail.
  'account.readByAdmin',
  // An administrator changed the account's platform fields (system.users.update,
  // system.users.delete), in the account's own trail.
  'account.platformFields.changedByAdmin'
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.audit.get',
  'system.certs.list',
  'system.mailTemplates.list',
  'system.mailTemplates.get',
  'system.mailTemplates.validate'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.audit.read',
  'admin.platformTrail.pruned',
  'admin.accountTrails.pruned',
  'admin.eventDeletionRecords.pruned',
  'admin.cli.trail.exported',
  'system.certs.renew',
  'system.mailTemplates.set',
  'system.mailTemplates.delete',
  'system.mail.sendTest',
  'system.users.validate',
  'system.users.update',
  'system.users.delete',
  'system.delegation.invite',
  'system.delegation.createAccount',
  'system.cores.ack',
  'system.cores.join',
  'system.cores.cert',
  'system.reg.servers.rename',
  'system.reg.invitations.create',
  'system.reg.records.set',
  'system.reg.records.delete',
  'system.reg.users.get',
  'system.reg.servers.users.list',
  'system.reg.invitations.list',
  // Declared in ../ApiMethods.ts: an admin read of an account's data goes to
  // the platform trail (and to the account's trail, `account.readByAdmin`).
  'system.getUserInfo',
  'system.getAccess',
  // Declared in ../ApiMethods.ts: no account in its context.
  'system.listUsers'
]);
