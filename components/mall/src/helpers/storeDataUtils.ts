/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { APIError, factory: apiErrors } = require('errors');
const { errors: dataStoreErrors } = require('@pryv/datastore');
// HACK: replace data store errors factory methods with API errors factory's
Object.assign(dataStoreErrors, apiErrors);

const LOCAL_STORE_ID = 'local';
const ACCOUNT_STORE_ID = 'account';
const MANAGED_STORE_ID = '_managed';
const STORE_ID_MARKER = ':';

const LocalStoreId = LOCAL_STORE_ID;
const AccountStoreId = ACCOUNT_STORE_ID;
const ManagedStoreId = MANAGED_STORE_ID;
export { LocalStoreId, AccountStoreId, ManagedStoreId, parseStoreIdAndStoreItemId, getFullItemId, isPassthroughStore, canonicalStreamId, throwAPIError };

/**
 * The canonical form of a stream id: the one string a guard can compare,
 * whatever store-prefixed spelling the client used. The parser below accepts
 * several spellings of the same stream (`:local:<id>` for `<id>`,
 * `:account::system:email` for `:system:email`, repeated prefixes); a guard
 * that tests the raw string would see a non-matching alias and pass, while the
 * store routes the write to the guarded stream. Every guard judges this form.
 *
 *   - local store: the in-store id (`:local:foo` -> `foo`, `:local::_cmc:x` ->
 *     `:_cmc:x`); the store root (`:local:`) becomes `*`. A nested prefix is
 *     resolved again (`:local::_system:x` -> `:_system:x`, the account store),
 *     which is stricter than the single-pass store routing: the guards then
 *     judge the account field the id names.
 *   - account store: the canonical `:system:<f>` / `:_system:<f>` id
 *     (`:account::system:email` -> `:system:email`). A bare field through
 *     `:account:<f>` is left as is: it has no canonical spelling, and the
 *     account guards refuse an id that routes to the account store without
 *     being a known field id.
 *   - any other store: `:storeId:itemId`, normalised.
 */
function canonicalStreamId (id: string): string {
  let current = id;
  for (let i = 0; i < 8; i++) {
    // No closing store marker (`:az&`): not a store-prefixed id, nothing to
    // resolve; left as is for the callers' format checks to refuse.
    if (current.startsWith(STORE_ID_MARKER) && current.indexOf(STORE_ID_MARKER, 1) < 0) return current;
    const [storeId, itemId] = parseStoreIdAndStoreItemId(current);
    if (storeId === LOCAL_STORE_ID) {
      if (itemId === current) return current;
      current = itemId === '*' ? '*' : itemId;
      if (current === '*') return current;
      continue;
    }
    if (storeId === ACCOUNT_STORE_ID) {
      if (itemId.startsWith(':system:') || itemId.startsWith(':_system:')) return itemId;
      // A further store prefix inside (`:account::local::system:email`): the
      // store would take the field after the last colon; resolve it the same
      // way so the guards judge that field.
      if (itemId.startsWith(STORE_ID_MARKER) && itemId !== current) { current = itemId; continue; }
      return current;
    }
    return getFullItemId(storeId, itemId);
  }
  return current;
}

/**
 * Whether the given store uses "passthrough" IDs, i.e. store-internal IDs
 * are the same as external IDs (no prefix add/remove by Mall).
 *
 * - `local`: items have no store prefix (e.g. `myStream`)
 * - `account`: items keep their `:_system:` / `:system:` prefix as-is
 *
 */
function isPassthroughStore (storeId: string): boolean {
  return storeId === LOCAL_STORE_ID || storeId === ACCOUNT_STORE_ID;
}

/**
 * Extract the store id and the in-store item id (without the store reference) from the given item id.
 * For streams, converts the store's root pseudo-stream id (`:store:`) to `*`.
 */
function parseStoreIdAndStoreItemId (fullItemId: string): [string, string] {
  if (!fullItemId.startsWith(STORE_ID_MARKER)) return [LOCAL_STORE_ID, fullItemId];

  const endMarkerIndex = fullItemId.indexOf(STORE_ID_MARKER, 1);
  const storeId = fullItemId.substring(1, endMarkerIndex);

  // System streams route to the account store (passthrough: prefixed IDs preserved)
  if (storeId === 'system' || storeId === '_system') return [ACCOUNT_STORE_ID, fullItemId];

  // CMC plugin streams route to the local store (passthrough: prefixed IDs preserved).
  // CMC is a plugin (not a storage engine, see components/cmc/README.md "Design pillars");
  // its :_cmc:* events / accesses / streams live alongside the user's other data in main
  // storage. Special-cased here so the same routing-by-prefix pattern that ships :_system:
  // also covers :_cmc: without forcing CMC to register its own storage backend.
  if (storeId === '_cmc') return [LOCAL_STORE_ID, fullItemId];

  // Shared-secret streams route to the local store on the same terms as CMC:
  // another namespace-owning plugin, not a storage engine, whose items are
  // ordinary events living beside the user's other data.
  if (storeId === '_shared-secrets') return [LOCAL_STORE_ID, fullItemId];

  // Account-delegation streams route to the local store on the same terms as
  // CMC: a namespace-owning plugin (not a storage engine) whose :_delegation:*
  // anchors/mirrors are ordinary events living beside the user's other data.
  if (storeId === '_delegation') return [LOCAL_STORE_ID, fullItemId];

  // The multiple-emails container routes to the local store on the same terms.
  // The `:_system:` prefix cannot host it: every :_system: / :system: stream
  // routes to the single-field account adapter, which stores one value per
  // field and blocks deletion. The container needs one ordinary event per
  // email, so it is a guarded local-store stream like the namespaces above.
  if (storeId === '_emails') return [LOCAL_STORE_ID, fullItemId];

  let storeItemId: string;
  if (endMarkerIndex === (fullItemId.length - 1)) { // ':storeId:', i.e. pseudo-stream representing store root
    storeItemId = '*';
  } else {
    storeItemId = fullItemId.substring(endMarkerIndex + 1);
  }
  // A local-store prefix wrapped around a managed-store id (`:local::_managed:x`,
  // repeated or not) routes to the managed store, as `canonicalStreamId`
  // resolves it: the store a write reaches and the id every guard judges are
  // then the same. (The local store never holds an id starting with a colon
  // outside its namespaces, so nothing routed there before is moved.)
  if (storeId === LOCAL_STORE_ID && storeItemId.startsWith(STORE_ID_MARKER)) {
    const inner = parseStoreIdAndStoreItemId(storeItemId);
    if (inner[0] === MANAGED_STORE_ID) return inner;
  }
  return [storeId, storeItemId];
}

/**
 * Get full item id from the given store id and in-store item id.
 * For streams, converts the `*` id to the store's root pseudo-stream (`:store:`).
 * Passthrough stores (local, account) return the item id unchanged, `*` included.
 */
function getFullItemId (storeId: string, storeItemId: string): string {
  // Passthrough stores: store-internal IDs ARE the external IDs
  if (isPassthroughStore(storeId)) return storeItemId;
  return STORE_ID_MARKER + storeId + STORE_ID_MARKER + (storeItemId === '*' ? '' : storeItemId);
}

/**
 * Handle the given error from a data store, wrapping it as an API error if needed
 * before throwing it further.
 */
function throwAPIError (err: unknown, storeId: string | null): never {
  let e: Error = err instanceof Error ? err : new Error(String(err));
  if (!(e instanceof APIError)) {
    e = apiErrors.unexpectedError(e);
  }
  if (storeId != null) {
    e.message = `Error from data store "${storeId}": ${e.message}`;
  }
  throw e;
}
