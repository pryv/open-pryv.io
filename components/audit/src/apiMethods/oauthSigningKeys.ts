/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Audit method ids of the OpenID Connect signing keys of the platform (the
 * sealed platform row `oauth.signingKeys`). Joined into the lists of
 * ../ApiMethods.ts (all, notAudited, withoutUser: see apiMethods/platformConfig.ts).
 *
 * `system.oauthSigningKeys.generate` / `.promote` / `.retire`: one act of the
 * rotation, recorded with `key`, `action`, the `kid` acted on and its public
 * `thumbprint` (RFC 7638), `force: true` and the guards it lifted
 * (`overridden`) when forced, the revision, and `before` / `after` as
 * `{ set, fingerprint, kids }` of the row. Never a private key.
 *
 * `admin.cli.oauthSigningKeys.generate` / `.promote` / `.retire` / `.adopt`:
 * the same acts by `bin/platform-config.js signing-keys` from a core's shell,
 * recorded by the tool in this core's platform trail with `subject: { via:
 * 'cli', osUser }` and the same members (`adopt`: the kids added and those
 * skipped).
 */
export const CLI_ACTS: readonly string[] = Object.freeze([
  'admin.cli.oauthSigningKeys.generate',
  'admin.cli.oauthSigningKeys.promote',
  'admin.cli.oauthSigningKeys.retire',
  'admin.cli.oauthSigningKeys.adopt'
]);
export const all: readonly string[] = Object.freeze([
  'system.oauthSigningKeys.get',
  'system.oauthSigningKeys.generate',
  'system.oauthSigningKeys.promote',
  'system.oauthSigningKeys.retire',
  ...CLI_ACTS
]);
export const notAudited: readonly string[] = Object.freeze([
  'system.oauthSigningKeys.get'
]);
export const withoutUser: readonly string[] = Object.freeze([
  'system.oauthSigningKeys.generate',
  'system.oauthSigningKeys.promote',
  'system.oauthSigningKeys.retire',
  ...CLI_ACTS
]);
