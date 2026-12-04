/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Placeholder and weak-secret detection for configuration values.
 *
 * One predicate for the boot validation (which `bin/check-config.js` reuses),
 * the bootstrap bundle issuer, the mail capability check, the effective
 * configuration redaction and the platform secret fingerprints, so they never
 * disagree on what counts as "not set yet".
 */

export const MIN_SECRET_LENGTH = 16;

const PLACEHOLDER_SECRETS: readonly string[] = ['override me', 'overrideme', 'override-me', 'override_me', 'changeme', 'change me',
  'change-me', 'change_me', 'secret', 'password', 'admin', 'adminkey', 'todo', 'xxx'];

// "OVERRIDE ME", "CHANGE_ME_WITH_SOMETHING", "please-replace-me", … anywhere in the value.
export const PLACEHOLDER_PATTERN = /(^|[^a-z])(override|change|replace)[ _-]?me([^a-z]|$)/i;

/** True when the value is a template placeholder rather than a real setting. */
export function isPlaceholderValue (value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return PLACEHOLDER_PATTERN.test(value) || PLACEHOLDER_SECRETS.includes(value.trim().toLowerCase());
}

// Secrets published in this repository for development and tests
// (config/development-config.yml, config/libjs-test-config.yml,
// scripts/components-run). Fine there; in production they are as good as no
// secret. Shorter test values are already refused by MIN_SECRET_LENGTH.
const PUBLIC_DEVELOPMENT_SECRETS: readonly string[] = [
  'WLthDQK7GoYZINg7uIeWN9eANnj2BSh4zEZmRPyR5y0=', // platform.piiHmacKey
  'dev-only-admin-access-key', // auth.adminAccessKey
  'dev-only-files-read-token-secret', // auth.filesReadTokenSecret
  'libjs-test-files-secret', // auth.filesReadTokenSecret
  'rt-admin-roundtrip-key', // auth.adminAccessKey, former backup round-trip value
  'rt-files-secret-roundtrip' // auth.filesReadTokenSecret, former backup round-trip value
];

/**
 * Why a secret value is not acceptable, or null when it is.
 * `production` also enforces MIN_SECRET_LENGTH and refuses the values
 * published for development and tests.
 */
export function weakSecretReason (value: unknown, options: { production?: boolean } = {}): string | null {
  if (typeof value !== 'string') return null;
  if (isPlaceholderValue(value)) return 'is a placeholder value';
  if (options.production === true && PUBLIC_DEVELOPMENT_SECRETS.includes(value.trim())) {
    return 'is the public development/test value';
  }
  if (options.production === true && value.length < MIN_SECRET_LENGTH) {
    return `is shorter than ${MIN_SECRET_LENGTH} characters`;
  }
  return null;
}
