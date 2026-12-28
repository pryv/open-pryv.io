/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { isPlaceholderValue } from '../secretValues.ts';

/**
 * The keys of the certificate material stored in the platform store:
 * `letsEncrypt.atRestKey` (the key in effect: every write, the first read) and
 * `letsEncrypt.atRestKeyPrevious` (optional, during a rotation: the former
 * key, tried when the key in effect does not open a row). Both are base64 of
 * 32 bytes and the same on every core.
 *
 * The rows: `tls-acme-account` (the ACME account keys, one per ACME
 * directory) and `tls-cert/<hostname>` (each certificate's private key).
 */

/** The size of a decoded key. */
const KEY_BYTES = 32;

/** The platform store key of the ACME account row. */
export const ACME_ACCOUNT_ROW = 'tls-acme-account';
/** The platform store key of the certificate row of `hostname`. */
export function certificateRow (hostname: string): string {
  return 'tls-cert/' + hostname;
}

type RowsStore = { deleteCertificate (hostname: string): Promise<unknown>; deletePlatformKv (key: string): Promise<unknown> };

/**
 * Removes the certificate rows of `hostnames`, in order, then (`account`) the
 * ACME account row; stops at the first removal that fails. Says what was
 * removed either way, so that a stopped run is recorded as far as it went
 * (`error`: why it stopped).
 */
export async function removeCertificateRows (db: RowsStore, hostnames: string[], account: boolean): Promise<{ rows: string[]; hostnames: string[]; account: boolean; error: Error | null }> {
  const removed = { rows: [] as string[], hostnames: [] as string[], account: false, error: null as Error | null };
  try {
    for (const hostname of hostnames) {
      await db.deleteCertificate(hostname);
      removed.rows.push(certificateRow(hostname));
      removed.hostnames.push(hostname);
    }
    if (account) {
      await db.deletePlatformKv(ACME_ACCOUNT_ROW);
      removed.rows.push(ACME_ACCOUNT_ROW);
      removed.account = true;
    }
  } catch (err) {
    removed.error = err instanceof Error ? err : new Error(String(err));
  }
  return removed;
}

type Getter = (key: string) => unknown;

function isUnset (value: unknown): boolean {
  return value == null || value === '';
}

/** A base64 value that decodes to 32 bytes, else null. */
export function decodeAtRestKey (value: unknown): Buffer | null {
  if (typeof value !== 'string' || value === '') return null;
  const key = Buffer.from(value, 'base64');
  return key.length === KEY_BYTES ? key : null;
}

/**
 * The decoded `letsEncrypt.atRestKeyPrevious`, or null when unset or equal to
 * `current` (nothing to fall back to). Throws, with the operator's fix, when
 * set but not base64 of 32 bytes.
 */
export function atRestKeyPreviousOf (get: Getter, current: Buffer): Buffer | null {
  const raw = get('letsEncrypt:atRestKeyPrevious');
  if (isUnset(raw)) return null;
  const key = decodeAtRestKey(raw);
  if (key == null) {
    throw new Error('letsEncrypt.atRestKeyPrevious must be base64 of 32 bytes (the former letsEncrypt.atRestKey), or be removed');
  }
  return key.equals(current) ? null : key;
}

/**
 * Why `letsEncrypt.atRestKeyPrevious` cannot be used, if it cannot: set but
 * not base64 of 32 bytes, or equal to `letsEncrypt.atRestKey`. A placeholder
 * or a weak value is reported by the secret rule of the optional secrets
 * (`OPTIONAL_SECRET_PATHS`), not here. A message never carries a value.
 * `get` reads colon paths.
 */
export function atRestKeyPreviousProblems (get: Getter): string[] {
  const raw = get('letsEncrypt:atRestKeyPrevious');
  if (isUnset(raw)) return [];
  if (typeof raw !== 'string') return ['letsEncrypt.atRestKeyPrevious must be a string (base64 of 32 bytes)'];
  if (isPlaceholderValue(raw)) return [];
  const previous = decodeAtRestKey(raw);
  if (previous == null) {
    return ['letsEncrypt.atRestKeyPrevious does not decode (base64) to 32 bytes: set it to the former letsEncrypt.atRestKey, or remove it'];
  }
  const current = decodeAtRestKey(get('letsEncrypt:atRestKey'));
  if (current != null && current.equals(previous)) {
    return ['letsEncrypt.atRestKeyPrevious equals letsEncrypt.atRestKey: during a rotation letsEncrypt.atRestKey holds the new key and ' +
      'letsEncrypt.atRestKeyPrevious the former one; otherwise remove letsEncrypt.atRestKeyPrevious'];
  }
  return [];
}
