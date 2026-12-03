/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHmac } from 'node:crypto';

/**
 * The fingerprints of the platform-wide secrets a core holds in its files
 * (they open the platform store or other secrets, so they never enter it),
 * published on the core's row of the platform (`secretFingerprints`, by
 * `Platform.registerSelf`): the portal tells whether every core holds the
 * same value, without any value leaving a core.
 *
 * A fingerprint is the first 8 hex characters of
 * `HMAC-SHA-256(secret, "pryv-secret-fingerprint:" + key)`: keyed by the
 * secret itself, so equal secrets give equal fingerprints and a reader learns
 * nothing else (the boot refuses weak secrets). An unset or empty secret has
 * no fingerprint.
 */

export const SECRET_FINGERPRINT_KEYS: readonly string[] = Object.freeze([
  'auth.adminAccessKey',
  'auth.filesReadTokenSecret',
  'platform.piiHmacKey',
  'letsEncrypt.atRestKey',
  'cluster.peerKey',
  'accountErasure.ledger.hmacKey',
  'storages.engines.rqlite.auth.password'
]);

const LABEL = 'pryv-secret-fingerprint:';
const LENGTH = 8;

export function secretFingerprint (secret: string, key: string): string {
  return createHmac('sha256', secret).update(LABEL + key).digest('hex').slice(0, LENGTH);
}

/** The fingerprints of the secrets this core holds (its configuration), by key. */
export function secretFingerprints (config: { get: (key: string) => unknown }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SECRET_FINGERPRINT_KEYS) {
    const value = config.get(key.split('.').join(':'));
    if (typeof value === 'string' && value !== '') out[key] = secretFingerprint(value, key);
  }
  return out;
}
