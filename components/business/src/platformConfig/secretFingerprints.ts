/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHmac } from 'node:crypto';
import { weakSecretReason } from '../secretValues.ts';

/**
 * The fingerprints of the platform-wide secrets a core holds in its files
 * (they open the platform store or other secrets, so they never enter it),
 * published on the core's row of the platform (`secretFingerprints`, by
 * `Platform.registerSelf`): the portal tells whether every core holds the
 * same value, without any value leaving a core.
 *
 * A fingerprint is the first 8 hex characters of
 * `HMAC-SHA-256(secret, "pryv-secret-fingerprint:" + key)`: keyed by the
 * secret itself, so equal secrets give equal fingerprints. Whoever reads one
 * can test a guess of the secret offline, so a fingerprint is published
 * only for a secret the production rule accepts (`weakSecretReason` with
 * `production: true`: at least 16 characters, not a placeholder nor a value
 * published for development), whatever this core's NODE_ENV; a shorter or
 * published value gets none ("not published"), and so does an unset or
 * empty secret. The list route answers them to `config:security` holders only.
 */

export const SECRET_FINGERPRINT_KEYS: readonly string[] = Object.freeze([
  'auth.adminAccessKey',
  'auth.filesReadTokenSecret',
  'platform.piiHmacKey',
  'letsEncrypt.atRestKey',
  'letsEncrypt.atRestKeyPrevious',
  'cluster.peerKey',
  'accountErasure.ledger.hmacKey',
  'storages.engines.rqlite.auth.password'
]);

const LABEL = 'pryv-secret-fingerprint:';
const LENGTH = 8;

export function secretFingerprint (secret: string, key: string): string {
  return createHmac('sha256', secret).update(LABEL + key).digest('hex').slice(0, LENGTH);
}

/** Whether a fingerprint of `value` may be published: a non-empty string the production secret rule accepts. */
export function fingerprintable (value: unknown): value is string {
  return typeof value === 'string' && value !== '' && weakSecretReason(value, { production: true }) == null;
}

/** The fingerprints of the secrets this core holds (its configuration), by key: only for the secrets strong enough (see above). */
export function secretFingerprints (config: { get: (key: string) => unknown }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SECRET_FINGERPRINT_KEYS) {
    const value = config.get(key.split('.').join(':'));
    if (fingerprintable(value)) out[key] = secretFingerprint(value, key);
  }
  return out;
}
