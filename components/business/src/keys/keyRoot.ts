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
 *      also sent as a credential): from `KEY_ROOT_MANDATORY_FROM` a start and
 *      a checked tool refuse it (`describeKeyRoot`, `keyRootBeforeTool`); it
 *      is still read for the diagnosis (`bin/keys.js status`);
 *   3. else none.
 * A purpose with a dedicated key (`auth.accessTokensKey`,
 * `services.mfa.methods.totp.secretsKey`, ...) uses that key first; the
 * callers decide.
 *
 * Setting `auth.keyRoot` to the value `auth.adminAccessKey` holds gives every
 * derived key unchanged, byte for byte: the admin key can then be rotated
 * without touching stored data.
 *
 * `auth.keyRootPrevious` names the root the platform ran under before
 * `auth.keyRoot`: what was made under it and cannot be re-keyed (the transfer
 * links already mailed) is still accepted while it is set. Nothing is derived
 * from it for new data. The platform rows (secret rows, telemetry headers,
 * boot cache) are read under it only while the platform row records it
 * (`readKeyRootPreviousForPlatformRows`).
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

/**
 * The release from which a core without `auth.keyRoot` does not start (this
 * release and the later ones): `describeKeyRoot` reports it as a problem, the
 * start and the setup check refuse it, the command-line tools refuse to run.
 */
export const KEY_ROOT_MANDATORY_FROM = '2.0.0-rc.112';

/** The problem while `auth.keyRoot` is not set (and `auth.adminAccessKey` is): no value in it. */
export const KEY_ROOT_UNSET_PROBLEM = 'auth.keyRoot is not set: since ' + KEY_ROOT_MANDATORY_FROM + ' a core without it ' +
  'does not start (the keys of stored tokens, TOTP secrets, the erasure ledger and others would be derived from ' +
  'auth.adminAccessKey, which is also sent as a credential). Existing platform: set auth.keyRoot to the current value of ' +
  'auth.adminAccessKey on every core and restart (every derived key stays the same, nothing stored changes), then ' +
  'rotate auth.adminAccessKey. New platform: a random value of 32 characters or more (`openssl rand -base64 32`).';
/** The warning while `auth.adminAccessKey` equals `auth.keyRootPrevious`. */
export const KEY_ROOT_PREVIOUS_IS_ADMIN_KEY_WARNING = 'auth.adminAccessKey equals auth.keyRootPrevious: the admin key still ' +
  'holds the previous key root: rotate it (set a new value on every core).';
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

/**
 * `auth.keyRootPrevious`, the root the platform ran under before
 * `auth.keyRoot` (a string used as is, never decoded), or null when it is not
 * set. Throws when it is set to something else than a string. Config only:
 * the platform row decides nothing here (an unrecorded value only widens what
 * verifies with a value the operator put in the file).
 */
export function readKeyRootPrevious (config: ConfigReader): { ikm: string } | null {
  const previous = config.get('auth:keyRootPrevious');
  if (previous == null || previous === '') return null;
  if (typeof previous !== 'string') throw new Error('auth.keyRootPrevious must be a string');
  return { ikm: previous };
}

/**
 * The environment variable holding the check values the platform row
 * `key-root/check` recorded when this process last read it (comma
 * separated): set by every read of the row (`verifyKeyRoot`, a load of the
 * platform configuration), inherited by the workers the master forks.
 */
export const KEY_ROOT_RECORDED_ENV = 'PRYV_KEY_ROOT_RECORDED_CHECKS';

/** Notes the check values the platform row records (see KEY_ROOT_RECORDED_ENV). */
export function noteRecordedKeyRoots (checks: readonly string[]): void {
  process.env[KEY_ROOT_RECORDED_ENV] = checks.join(',');
}

/** Forgets what `noteRecordedKeyRoots` noted (tests). */
export function forgetRecordedKeyRootsForTests (): void {
  delete process.env[KEY_ROOT_RECORDED_ENV];
}

/**
 * `auth.keyRootPrevious` for the platform rows (the platform secret rows, the
 * telemetry headers, the boot cache): null also once this process has read a
 * platform row that does not record it (after `change-root finish`, or a
 * stray value), so a row sealed under the former root is no longer applied.
 * Before any read of the row in this process (the boot cache, read before the
 * store), the setting as it is. The transfer links read
 * `readKeyRootPrevious` (they stay accepted while it is set). Throws as
 * `readKeyRootPrevious`.
 */
export function readKeyRootPreviousForPlatformRows (config: ConfigReader): { ikm: string } | null {
  const previous = readKeyRootPrevious(config);
  if (previous == null) return null;
  const noted = process.env[KEY_ROOT_RECORDED_ENV];
  if (noted == null) return previous;
  return noted.split(',').includes(keyRootCheck(previous.ikm)) ? previous : null;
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
  describePrevious(config.get('auth:keyRootPrevious'), root, adminKey, problems, warnings);
  if (root == null || root === '') {
    // Said only while the legacy derivation would be in effect (no admin key: no derived key at all).
    if (typeof adminKey !== 'string' || adminKey.length === 0) return { problems, warnings, source: null };
    problems.push(KEY_ROOT_UNSET_PROBLEM);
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

/**
 * `auth.keyRootPrevious`: only with a real `auth.keyRoot` (a change needs a
 * root of its own, the admin key cannot be the new root), never equal to it,
 * a string, not a placeholder. No length rule: the previous root may be a
 * short legacy admin key.
 */
function describePrevious (previous: unknown, root: unknown, adminKey: unknown, problems: string[], warnings: string[]): void {
  if (previous == null || previous === '') return;
  if (typeof previous !== 'string') {
    problems.push('auth.keyRootPrevious must be a string (used as is, never decoded)');
    return;
  }
  if (root == null || root === '') {
    problems.push('auth.keyRootPrevious is set while auth.keyRoot is not: a change of the key root needs auth.keyRoot set to ' +
      'the new root (the admin key cannot be one). Remove auth.keyRootPrevious, or set auth.keyRoot.');
  } else if (previous === root) {
    problems.push('auth.keyRootPrevious must differ from auth.keyRoot');
  }
  // The placeholder rule of the bootstrap bundle (`isUsableSecret`): a value that boots is one a bundle carries.
  const placeholder = weakSecretReason(previous) ?? (previous.includes('REPLACE') ? 'is a placeholder value' : null);
  if (placeholder != null) problems.push('auth.keyRootPrevious ' + placeholder + ': set it to the former value of auth.keyRoot, or remove it.');
  if (previous === adminKey) warnings.push(KEY_ROOT_PREVIOUS_IS_ADMIN_KEY_WARNING);
}
