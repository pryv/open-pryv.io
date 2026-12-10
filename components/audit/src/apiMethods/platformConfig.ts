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
/**
 * `admin.cli.platformConfig.orphansAllowed`: a write of
 * `bin/platform-config.js` with `--allow-orphans` that left a core's hosting
 * or an active administrator grant's scope out of the `hostings` hierarchy
 * (which the API refuses), recorded the same way with the cores and grants
 * it left out.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.platformConfig.ledgerRetentionShortened',
  'admin.cli.platformConfig.orphansAllowed'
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
  // a core opened or closed to new accounts (its core-info row)
  'system.cores.setAvailability',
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
  'system.cores.setAvailability',
  ...CLI_ACTS
]);
