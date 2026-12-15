/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Keyed hash for the store keys built from a client address or an email: the
 * failed-password and password-reset budgets, the /reg/access creation budget,
 * the email challenges, verification codes and verification-mail slots
 * (platform database), and the
 * per-address budgets and markers of the unauthenticated routes (cluster store).
 * A listing of those keys under a plain sha256 is reversed by enumerating
 * addresses or running a mailing list through it. An HMAC under a platform-wide
 * secret is not.
 *
 * The HMAC key is HKDF-derived from the platform key root (`auth.keyRoot`,
 * else `auth.adminAccessKey`) with its own purpose label. That root is
 * identical on every core (the bootstrap bundle carries it), so every core
 * computes the same store key for the same input. Changing it only resets the
 * budgets and challenges in flight.
 *
 * Without a root (a bare development core), the plain sha256 is used, the
 * same as before.
 */

import { createHash, createHmac } from 'node:crypto';
import { getConfigSync, getLogger } from '@pryv/boiler';
import { purposeKey } from '../keys/keyRoot.ts';

export const STORE_KEY_HASH_PURPOSE = 'store-key-hash-v1';

let fallbackWarned = false;

// A server does not boot without the setting, so only a process whose config
// is not loaded reaches the fallback; it would compute other keys than its
// siblings (a budget or a code not found), hence the warning.
function warnFallbackOnce (): void {
  if (fallbackWarned) return;
  fallbackWarned = true;
  try {
    getLogger('store-key-hash').warn('no key root (auth.keyRoot, auth.adminAccessKey) is readable in this process: store keys built from ' +
      'client addresses and emails use an unkeyed sha256 here, unlike the other processes of the platform.');
  } catch { /* no logger yet either */ }
}

function currentKey (): Buffer | null {
  let config: { get: (key: string) => unknown };
  // Read per call (config not ready yet: the unkeyed fallback, like a core without the setting).
  try { config = getConfigSync(); } catch { return null; }
  return purposeKey(config, STORE_KEY_HASH_PURPOSE);
}

/** Hex HMAC-SHA256 of `value` under the platform's store-key secret (see above). */
export function storeKeyHash (value: string): string {
  const key = currentKey();
  if (key == null) {
    warnFallbackOnce();
    return createHash('sha256').update(value).digest('hex');
  }
  return createHmac('sha256', key).update(value).digest('hex');
}
