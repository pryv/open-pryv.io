/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHmac } from 'node:crypto';
import { deriveKey, encrypt, decrypt } from '../acme/AtRestEncryption.ts';
import { stableStringify } from '../effectiveConfig/redact.ts';
import { readKeyRoot, readKeyRootPreviousForPlatformRows } from '../keys/keyRoot.ts';

/**
 * The OTLP headers of the telemetry backend (its credential), stored in their
 * own platform-store row (`observability/otlp-headers`), encrypted under
 * HKDF(key root, 'observability-otlp-headers').
 *
 * Two forms:
 * - v1 (earlier releases, and a `set-header` with no stored endpoint): the
 *   JSON of the header map, authenticated data `observability:otlp-headers`.
 *   Unbound: sent to whatever endpoint is in effect.
 * - v2 (bound): `{ v: 2, endpoint, headers, pad }` padded to a multiple of 256
 *   bytes, authenticated data `observability:otlp-headers:v2`. `endpoint` is
 *   the stored endpoint at the write (trailing `/` dropped): a core whose
 *   effective endpoint is another one sends no stored header.
 *
 * Reading tries v2, then v1. Never a message with a header name or value.
 */

export const OTLP_HEADERS_ROW = 'otlp-headers';
export const OTLP_HEADERS_PURPOSE = 'observability-otlp-headers';
export const V1_CONTEXT = 'observability:otlp-headers';
export const V2_CONTEXT = 'observability:otlp-headers:v2';
const PAD_BLOCK = 256;
const FINGERPRINT_LABEL = 'pryv observability headers fingerprint v1';

export type HeaderMap = Record<string, string>;
/** A stored row opened: its form, its headers, and for v2 the endpoint they were entered for (null: unbound). */
export type OpenedHeaders = { form: 'v1'; headers: HeaderMap } | { form: 'v2'; headers: HeaderMap; endpoint: string | null };

/** The key of the row from a key root given as text (`auth.keyRoot`, else `auth.adminAccessKey`). */
export function headersKey (rootIkm: string): Buffer {
  return deriveKey(Buffer.from(rootIkm, 'utf8'), OTLP_HEADERS_PURPOSE);
}

/** An endpoint as the binding compares it: trailing `/` dropped; null when unset. */
export function normalEndpoint (endpoint: unknown): string | null {
  if (typeof endpoint !== 'string' || endpoint === '') return null;
  return endpoint.replace(/\/+$/, '');
}

/** Only the entries whose value is a text (as the emitter sends them). */
function headerMapOf (v: unknown): HeaderMap | null {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: HeaderMap = {};
  for (const [name, value] of Object.entries(v as Record<string, unknown>)) if (typeof value === 'string') out[name] = value;
  return out;
}

/** The v2 row of `headers` entered for `endpoint` (null: unbound), sealed with `key`. */
export function sealHeaders (key: Buffer, headers: HeaderMap, endpoint: string | null): string {
  const body = { v: 2, endpoint: normalEndpoint(endpoint), headers };
  const bare = Buffer.byteLength(JSON.stringify({ ...body, pad: '' }), 'utf8');
  const pad = ' '.repeat((PAD_BLOCK - bare % PAD_BLOCK) % PAD_BLOCK);
  return encrypt(JSON.stringify({ ...body, pad }), key, V2_CONTEXT);
}

/** The v1 row of `headers` (unbound, the form of earlier releases), sealed with `key`. */
export function sealHeadersV1 (key: Buffer, headers: HeaderMap): string {
  return encrypt(JSON.stringify(headers), key, V1_CONTEXT);
}

/** A stored row opened with `key` (v2, then v1), or null when it does not open (or is empty). Never throws. */
export function openHeaders (key: Buffer, stored: string | null | undefined): OpenedHeaders | null {
  if (typeof stored !== 'string' || stored === '') return null;
  try {
    const body = JSON.parse(decrypt(stored, key, V2_CONTEXT).toString('utf8'));
    const headers = headerMapOf(body?.headers);
    if (body?.v === 2 && headers != null) return { form: 'v2', headers, endpoint: normalEndpoint(body.endpoint) };
  } catch { /* not v2 under this key: v1 next */ }
  try {
    const headers = headerMapOf(JSON.parse(decrypt(stored, key, V1_CONTEXT).toString('utf8')));
    if (headers != null) return { form: 'v1', headers };
  } catch { /* does not open */ }
  return null;
}

/**
 * The keys that may open the row on a core: its key root's, then, while a
 * declared change of root is in progress, its previous root's
 * (`auth.keyRootPrevious`, while the platform row records it), so the headers
 * keep applying on a core switched to the new root until `secrets rekey`
 * seals them again; once the change is finished, no longer. A setting that
 * cannot be read gives no key (a broken credential never stops a core).
 */
export function headersKeys (config: { get: (key: string) => unknown }): Buffer[] {
  const out: Buffer[] = [];
  try {
    const root = readKeyRoot(config);
    if (root != null) out.push(headersKey(root.ikm));
  } catch { /* no key from it */ }
  try {
    const previous = readKeyRootPreviousForPlatformRows(config);
    if (previous != null) out.push(headersKey(previous.ikm));
  } catch { /* no key from it */ }
  return out;
}

/** A stored row opened with the first of `keys` that opens it, with that key (for its fingerprint); null when none does. */
export function openHeadersWithAny (keys: readonly Buffer[], stored: string | null | undefined): { opened: OpenedHeaders; key: Buffer } | null {
  for (const key of keys) {
    const opened = openHeaders(key, stored);
    if (opened != null) return { opened, key };
  }
  return null;
}

/** Whether a stored row applies on a core whose effective endpoint is `endpoint`: v1 always, v2 when entered for it. */
export function headersApply (opened: OpenedHeaders, endpoint: unknown): boolean {
  return opened.form === 'v1' || opened.endpoint === null || opened.endpoint === normalEndpoint(endpoint);
}

/** The fingerprint of a header map under the row's key (8 hex characters): names and values, never shown. */
export function headersFingerprint (key: Buffer, headers: HeaderMap): string {
  const fpKey = createHmac('sha256', key).update(FINGERPRINT_LABEL).digest();
  return createHmac('sha256', fpKey).update(stableStringify(headers)).digest('hex').slice(0, 8);
}

/**
 * The row `stored` sealed again under `to`, in the same form (a v2 row keeps
 * the endpoint it was entered for, a v1 row stays unbound), when it opens
 * with one of `from`; null when it opens with none. For a change of the key
 * root (`bin/platform-config.js secrets rekey`, the declared root change).
 */
export function resealHeaders (stored: string, from: readonly Buffer[], to: Buffer): { stored: string; form: 'v1' | 'v2' } | null {
  for (const key of from) {
    const opened = openHeaders(key, stored);
    if (opened == null) continue;
    return opened.form === 'v2'
      ? { stored: sealHeaders(to, opened.headers, opened.endpoint), form: 'v2' }
      : { stored: sealHeadersV1(to, opened.headers), form: 'v1' };
  }
  return null;
}

/**
 * What `resealOtlpHeadersRow` reads and writes of the platform store. With
 * `replacePlatformKvIfValue` (the platform store has it), the write is a
 * compare-and-set on the raw row (`observability/<key>`, the key the store
 * gives the observability rows).
 */
export type ObservabilityRows = {
  getObservabilityValue: (key: string) => Promise<string | null>;
  setObservabilityValue: (key: string, value: string) => Promise<void>;
  replacePlatformKvIfValue?: (key: string, expected: string, next: string | null) => Promise<boolean>;
};

/** The raw key of an observability row in the platform store. */
const OBSERVABILITY_ROW_PREFIX = 'observability/';
const RESEAL_ATTEMPTS = 3;

/**
 * Seals the stored OTLP headers row again under the key root `newRootIkm`
 * when it opens under `oldRootIkm` (either form, kept): `resealed`; `current`
 * when it already opens under the new root (nothing written); `unopened` when
 * it opens under neither (left as it is); `none` when there is no row (or an
 * empty one). `dryRun`: nothing written. The write is a compare-and-set on the
 * row read when the store offers it: headers written meanwhile are read and
 * judged again (never replaced by the former ones), an error after
 * RESEAL_ATTEMPTS tries. No value is answered or logged.
 */
export async function resealOtlpHeadersRow (db: ObservabilityRows, oldRootIkm: string, newRootIkm: string,
  opts: { dryRun?: boolean } = {}): Promise<'resealed' | 'current' | 'unopened' | 'none'> {
  const to = headersKey(newRootIkm);
  for (let attempt = 0; attempt < RESEAL_ATTEMPTS; attempt++) {
    const stored = await db.getObservabilityValue(OTLP_HEADERS_ROW);
    if (stored == null || stored === '') return 'none';
    if (openHeaders(to, stored) != null) return 'current';
    const resealed = resealHeaders(stored, [headersKey(oldRootIkm)], to);
    if (resealed == null) return 'unopened';
    if (opts.dryRun === true) return 'resealed';
    if (typeof db.replacePlatformKvIfValue !== 'function') {
      await db.setObservabilityValue(OTLP_HEADERS_ROW, resealed.stored);
      return 'resealed';
    }
    if (await db.replacePlatformKvIfValue(OBSERVABILITY_ROW_PREFIX + OTLP_HEADERS_ROW, stored, resealed.stored)) return 'resealed';
  }
  throw new Error('the stored OTLP headers kept changing during their re-seal: run it again');
}
