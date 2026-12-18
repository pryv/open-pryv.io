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
/**
 * `admin.cli.coreConfig.set` / `.unset` / `.prune`: a write of
 * `bin/platform-config.js core ...` on the rows of a core (this core's own
 * rows; `prune` the rows of a core that left the platform), recorded the
 * same way with the core, the key and the values before and after.
 */
/**
 * `admin.cli.platformConfig.set` / `.unset`: a write of a secret key
 * (`KeyDef.secret`) of the platform rows by `bin/platform-config.js` (set
 * --secret, seed --with-secrets, import, unset), recorded the same way with
 * the key and `before` / `after` as `{ set, fingerprint }`, `secret: true`:
 * never a value. (A secret of a row of a core is recorded under
 * `admin.cli.coreConfig.*` the same way.)
 *
 * `admin.cli.platformConfig.rekey` / `admin.cli.coreConfig.rekey`: a re-key
 * by `bin/platform-config.js secrets rekey` / `core secrets rekey` (the
 * secret rows sealed again under the current key root / `core.secretsKey`
 * from a former one): `rekey: true`, `secret: true`, each key with its
 * fingerprints before and after (a fingerprint changes with the key, the
 * value is the same), the keys left (`left`) and, for the platform, the
 * telemetry headers' outcome. Never a key or a value.
 *
 * The records of the API writes of a secret key (`system.platformConfig.set`
 * / `.delete`, `system.coreConfig.set` / `.delete`) carry `secret: true`,
 * `before` / `after` as `{ set, fingerprint }`, `changed`, and
 * `clearSecrets` (the bound secrets a change of their destination removed),
 * `notClearedSecrets` (those whose removal failed: their rows stay, not
 * applied). The record of a write of a destination key (either family) also
 * carries `leftSecrets` (`[{ coreId, key }]`: the override rows of other
 * cores bound to it, never removed through this core; they read
 * `secret-destination` there) and `notAppliedSecrets` (the platform secrets a
 * row of this core moved the destination of: this core no longer applies
 * them, their rows stay).
 *
 * `system.ssoProviders.set` / `.delete`: a change of one third-party sign-in
 * provider of a core (`sso.providers`, sealed), recorded with `target.coreId`,
 * `key`, the provider `id`, `issuerChanged`, `secretChanged`, `secret: true`
 * and `before` / `after` as `{ set, fingerprint }` of the row: never a value.
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.platformConfig.ledgerRetentionShortened',
  'admin.cli.platformConfig.orphansAllowed',
  'admin.cli.platformConfig.set',
  'admin.cli.platformConfig.unset',
  'admin.cli.coreConfig.set',
  'admin.cli.coreConfig.unset',
  'admin.cli.coreConfig.prune',
  'admin.cli.platformConfig.rekey',
  'admin.cli.coreConfig.rekey'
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
  // the rows of one core (per-core keys), through that core
  'system.coreConfig.list',
  'system.coreConfig.get',
  'system.coreConfig.history',
  'system.coreConfig.set',
  'system.coreConfig.validate',
  'system.coreConfig.delete',
  'system.coreConfig.seed',
  // the third-party sign-in providers of one core, one at a time (a sealed row of that core)
  'system.ssoProviders.get',
  'system.ssoProviders.set',
  'system.ssoProviders.delete',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.ssoProviders.get',
  'system.platformConfig.list',
  'system.platformConfig.get',
  'system.platformConfig.history',
  'system.platformConfig.validate',
  'system.coreWorkers.get',
  'system.coreConfig.list',
  'system.coreConfig.get',
  'system.coreConfig.history',
  'system.coreConfig.validate'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.platformConfig.set',
  'system.platformConfig.delete',
  'system.platformConfig.seed',
  'system.coreConfig.set',
  'system.coreConfig.delete',
  'system.coreConfig.seed',
  'system.ssoProviders.set',
  'system.ssoProviders.delete',
  'system.coreWorkers.restart',
  'system.cores.setAvailability',
  ...CLI_ACTS
]);
