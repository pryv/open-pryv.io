/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Removal of the credentials a URL carries in its user part.
 *
 * In Pryv an API endpoint carries its token in the URL's user part
 * (`https://<token>@<host>/<user>/`), and such endpoints get stored in
 * places that are later read by callers who must not receive them: a consent
 * grant's `clientData` names the counterparty's endpoints, a lifecycle record
 * echoes an invite URL. These functions take the user part out and keep the
 * rest (scheme, host, path, query), which still says which endpoint is meant.
 *
 * The user part test itself has one definition, shared with the storage
 * engines and the plugins that seal such strings at rest:
 * `storages/interfaces/_shared/credentialStrings.ts`.
 */

import { withoutUrlUserinfo, hasUrlUserinfo } from 'storages/interfaces/_shared/credentialStrings.ts';

export { withoutUrlUserinfo, hasUrlUserinfo };

// Deeper than this, a value is dropped rather than returned as stored: a
// credential nested that deep must not come through, and no genuine
// clientData is anywhere near it.
const MAX_DEPTH = 32;

/**
 * A copy of `value` with `withoutUrlUserinfo` applied to every string, in
 * objects and arrays at any depth (what the API returns as JSON). Never
 * mutates the input (which may be a cached storage row). An own key named
 * `__proto__` is kept as data.
 */
export function withoutCredentialUrls (value: unknown, depth: number = 0): unknown {
  if (typeof value === 'string') return withoutUrlUserinfo(value);
  if (value == null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((v) => withoutCredentialUrls(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => [k, withoutCredentialUrls(v, depth + 1)]));
}
