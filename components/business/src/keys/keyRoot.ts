/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The key root: the source every purpose key without a dedicated setting is
 * derived from (HKDF-SHA256, one label per purpose): stored tokens and session
 * ids, the store-key hashes, transfer identities and links, the erasure ledger,
 * TOTP secrets, the observability credentials, the SMS destination counters,
 * the `mac` of the platform configuration's boot cache.
 *
 * In order:
 *   1. `auth.keyRoot` when set: an opaque string whose UTF-8 bytes are the
 *      HKDF input (never base64-decoded);
 *   2. else `auth.adminAccessKey`, the legacy derivation (the admin key is
 *      also sent as a credential, hence the warnings);
 *   3. else none.
 * A purpose with a dedicated key (`auth.accessTokensKey`,
 * `services.mfa.methods.totp.secretsKey`, ...) uses that key first; the
 * callers decide.
 *
 * Setting `auth.keyRoot` to the value `auth.adminAccessKey` holds gives every
 * derived key unchanged, byte for byte: the admin key can then be rotated
 * without touching stored data.
 */

import { createHmac } from 'node:crypto';
import { deriveKey } from '../acme/AtRestEncryption.ts';
import { weakSecretReason } from '../secretValues.ts';

type ConfigReader = { get: (key: string) => unknown };

export type KeyRootSource = 'keyRoot' | 'adminAccessKey';
export type KeyRoot = { ikm: string; source: KeyRootSource };

/** Label of the check value of a root (see keyRootCheck). */
export const KEY_ROOT_CHECK_PURPOSE = 'key-root-check-v1';
const CHECK_HEX_LENGTH = 16;
const CACHE_MAX_ENTRIES = 256;

/** The warning while `auth.keyRoot` is not set. */
export const KEY_ROOT_UNSET_WARNING = 'auth.keyRoot is not set: stored tokens, TOTP secrets, the erasure ledger and other ' +
  'keys are derived from auth.adminAccessKey, which is also sent as a credential. Set auth.keyRoot to the current value of ' +
  'auth.adminAccessKey on every core, then rotate auth.adminAccessKey. It becomes mandatory in a later release.';
/** The warning while `auth.keyRoot` equals `auth.adminAccessKey`. */
export const KEY_ROOT_EQUALS_ADMIN_KEY_WARNING = 'auth.keyRoot equals auth.adminAccessKey: rotate auth.adminAccessKey ' +
  '(set a new value on every core), the derived keys do not change.';

const cache: Map<string, Buffer> = new Map();

/**
 * The root in effect, or null when neither setting is usable. Throws when
 * `auth.keyRoot` is set to something else than a string (never a silent
 * fallback to the admin key).
 */
export function readKeyRoot (config: ConfigReader): KeyRoot | null {
  const root = config.get('auth:keyRoot');
  if (root != null && root !== '') {
    if (typeof root !== 'string') throw new Error('auth.keyRoot must be a string');
    return { ikm: root, source: 'keyRoot' };
  }
  const adminKey = config.get('auth:adminAccessKey');
  if (typeof adminKey === 'string' && adminKey.length > 0) return { ikm: adminKey, source: 'adminAccessKey' };
  return null;
}

/** HKDF(root, purpose) for a root string (cached). */
export function deriveFromRoot (ikm: string, purpose: string): Buffer {
  const cacheKey = purpose + '\u0000' + ikm;
  let key = cache.get(cacheKey);
  if (key == null) {
    if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
    key = deriveKey(ikm, purpose);
    cache.set(cacheKey, key);
  }
  return key;
}

/** HKDF(root in effect, purpose); null without a root. */
export function purposeKey (config: ConfigReader, purpose: string): Buffer | null {
  const root = readKeyRoot(config);
  return root == null ? null : deriveFromRoot(root.ikm, purpose);
}

/**
 * 16 hex characters identifying a root without revealing it: the first
 * characters of HMAC-SHA256(HKDF(root, 'key-root-check-v1'), 'check').
 */
export function keyRootCheck (ikm: string): string {
  return createHmac('sha256', deriveFromRoot(ikm, KEY_ROOT_CHECK_PURPOSE)).update('check').digest('hex').slice(0, CHECK_HEX_LENGTH);
}

/**
 * Problems (the boot refuses them) and warnings of the setting. No message
 * carries a configured value. `production` also refuses a short or a
 * published value, as for the other secrets.
 */
export function describeKeyRoot (config: ConfigReader, options: { production?: boolean } = {}): { problems: string[]; warnings: string[]; source: KeyRootSource | null } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const root = config.get('auth:keyRoot');
  const adminKey = config.get('auth:adminAccessKey');
  if (root == null || root === '') {
    // Said only while the legacy derivation is in effect (no admin key: no derived key at all).
    if (typeof adminKey !== 'string' || adminKey.length === 0) return { problems, warnings, source: null };
    warnings.push(KEY_ROOT_UNSET_WARNING);
    return { problems, warnings, source: 'adminAccessKey' };
  }
  if (typeof root !== 'string') {
    problems.push('auth.keyRoot must be a string (used as is, never decoded)');
    return { problems, warnings, source: null };
  }
  const weak = weakSecretReason(root, { production: options.production === true });
  if (weak != null) problems.push(`auth.keyRoot ${weak}: set it to the current value of auth.adminAccessKey (existing platform) or to a long random value (new platform).`);
  const distinct: Array<[string, unknown]> = [
    ['auth.filesReadTokenSecret', config.get('auth:filesReadTokenSecret')],
    ['the rqlite password (storages.engines.rqlite.auth.password)', config.get('storages:engines:rqlite:auth:password')]
  ];
  for (const [name, value] of distinct) {
    if (typeof value === 'string' && value.length > 0 && value === root) problems.push(`auth.keyRoot must differ from ${name}`);
  }
  if (root === adminKey) warnings.push(KEY_ROOT_EQUALS_ADMIN_KEY_WARNING);
  return { problems, warnings, source: 'keyRoot' };
}
