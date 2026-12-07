/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the platform-wide configuration held in the platform store.
 * Joined into the lists of ../ApiMethods.ts:
 * - all: every id (API methods and acts recorded directly);
 * - notAudited: ids of all that are never recorded (reads);
 * - withoutUser: recorded ids whose call has no account of this core in its context.
 */
/**
 * `admin.cli.platformConfig.ledgerRetentionShortened`: a write of
 * `bin/platform-config.js` with `--shorten-ledger-retention` that lowered or
 * deleted the store row of `accountErasure.ledger.retentionDays` (which the
 * API refuses), recorded by the tool itself in this core's platform trail
 * with `subject: { via: 'cli', osUser }`, the key, the values before and
 * after and `shortening: true`.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.platformConfig.ledgerRetentionShortened'
]);
export const all: readonly string[] = Object.freeze([
  'system.platformConfig.list',
  'system.platformConfig.get',
  'system.platformConfig.history',
  'system.platformConfig.set',
  // the dry run of a set (`?validateOnly=true`): nothing written, not recorded
  'system.platformConfig.validate',
  'system.platformConfig.delete',
  // this core's local values copied where the store has none
  'system.platformConfig.seed',
  // the restart of this core's workers (applies the keys read at boot)
  'system.coreWorkers.get',
  'system.coreWorkers.restart',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.platformConfig.list',
  'system.platformConfig.get',
  'system.platformConfig.history',
  'system.platformConfig.validate',
  'system.coreWorkers.get'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.platformConfig.set',
  'system.platformConfig.delete',
  'system.platformConfig.seed',
  'system.coreWorkers.restart',
  ...CLI_ACTS
]);
