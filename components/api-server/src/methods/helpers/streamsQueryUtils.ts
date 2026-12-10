/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Utilities for events.get stream queries.
 *
 * Documentation and specifications can be found on
 * https://github.com/pryv/docs-pryv/blob/master/pryv.io/events.get-filtering/README.md
 */
const util = require('util');
const { storeDataUtils } = require('mall');
const { findForbiddenChar } = require('../../schema/streamId.ts');
type StreamQueryLike = {
  any?: Array<StreamId>; // Any of the streamIds should match or "*" for all accessible streams
  all?: Array<StreamId>; // All of the streamIds should match
  not?: Array<StreamId>; // None of the streamIds should match
  storeId?: string;
};
type StreamId = string;
// `includeTrashed: true` asks for trashed streams whatever the query's state:
// used for exclusions, which must keep applying once the excluded stream is trashed.
type ExpandOptions = { includeTrashed?: boolean };
type ExpandSetFn = (streamIds: StreamId[], storeId: string, excludedIds?: StreamId[], opts?: ExpandOptions) => Promise<StreamId[]>;
type ExpandStreamFn = (streamId: StreamId, storeId: string, excludedIds?: StreamId[], opts?: ExpandOptions) => Promise<StreamId[]>;
type ExpandedQuery = {
  storeId?: string;
  any?: StreamId[];
  and?: Array<{ any?: StreamId[]; not?: StreamId[] }>;
};
/**
 * For backwardCompatibility with older streams parameter ['A', 'B'] transform it to streams query [{any: ['A', 'B']}]
 * Takes care of grouping by store. ['A', 'B', ':_audit:xx'] => [{any: ['A', 'B']}, {any: [':_audit:xx']}]
 * An array without any string is returned as is.
 * @throws - Error if mixed strings and other are found in array
 */
function transformArrayOfStringsToStreamsQuery (arrayOfQueries: Array<StreamId | StreamQueryLike>) {
  const { numStreamIds, streamIds } = countStreamIds(arrayOfQueries);
  if (numStreamIds === 0) { return arrayOfQueries; }
  if (numStreamIds !== arrayOfQueries.length) {
    throw new Error("Error in 'streams' parameter: streams queries and streamIds cannot be mixed");
  }
  // group streamIds per "store"
  const map: Record<string, StreamId[]> = {};
  for (const streamId of streamIds) {
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(streamId);
    if (map[storeId] == null) { map[storeId] = []; }
    map[storeId].push(streamId);
  }
  const arrayOfStreamQueries: StreamQueryLike[] = [];
  for (const v of Object.values(map)) {
    arrayOfStreamQueries.push({ any: v });
  }
  return arrayOfStreamQueries;
  function countStreamIds (arrayOfQueries: Array<StreamId | StreamQueryLike>) {
    const streamIds = arrayOfQueries.filter((item): item is StreamId => typeof item === 'string');
    return {
      numStreamIds: streamIds.length,
      streamIds
    };
  }
}
export { transformArrayOfStringsToStreamsQuery };
/**
 * Validates every stream query and sets its `storeId`, in place (see validateStreamsQuerySchemaAndSetStore).
 * @throws - Error if query does not respect the schema
 */
function validateStreamsQueriesAndSetStore (arrayOfQueries: StreamQueryLike[]) {
  arrayOfQueries.forEach((streamQuery: StreamQueryLike) => {
    validateStreamsQuerySchemaAndSetStore(arrayOfQueries, streamQuery);
  });
  return arrayOfQueries;
}
export { validateStreamsQueriesAndSetStore };
/**
 * throw an error if streamQuery is not of the form {any: all: not: } with `any` present (arrays of
 * string ids, no forbidden character, a well-formed store prefix, one store per query, `*` alone and
 * only in `any`, never next to `all`); strips the store prefix from the ids and sets `storeId`.
 * [{any: ['A', 'B']}, {any: [':_audit:xx']}] => [{any: ['A', 'B'], storeId: 'local'}, {any: ['xx'], storeId: '_audit'}]
 * @param arrayOfQueries  - the full request for error message
 */
function validateStreamsQuerySchemaAndSetStore (arrayOfQueries: StreamQueryLike[], streamQuery: StreamQueryLike) {
  /**
   * Get StoreID, add storeId property to query and remove eventual storeId from streamId
   * @param fullStreamId - a streamId with its store prefix
   */
  function validateAndAttachStore (fullStreamId: StreamId) {
    // queries must be grouped by store
    const [thisStoreId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(fullStreamId);
    if (streamQuery.storeId == null) { streamQuery.storeId = thisStoreId; }
    if (streamQuery.storeId !== thisStoreId) {
      throw new Error("Error in 'streams' parameter '" +
                objectToString(arrayOfQueries) +
                "' streams query: '" +
                objectToString(streamQuery) +
                "' queries must be grouped by store.");
    }
    return storeStreamId;
  }
  if (streamQuery.any == null) {
    throw new Error("Error in 'streams' parameter '" +
            objectToString(arrayOfQueries) +
            "' streams query: '" +
            objectToString(streamQuery) +
            "' must contain at least one of 'any' property.");
  }
  let hasAnyStar = false;
  for (const [property, arrayOfStreamIds] of Object.entries(streamQuery)) {
    if (!['all', 'any', 'not'].includes(property)) {
      throw new Error("Error in 'streams' parameter '" +
                objectToString(arrayOfQueries) +
                "' unknown property: '" +
                property +
                "' in streams query '" +
                objectToString(streamQuery) +
                "'");
    }
    if (!Array.isArray(arrayOfStreamIds)) {
      throw new Error("Error in 'streams' parameter '" +
                objectToString(arrayOfQueries) +
                "' value of : '" +
                property +
                "' must be an array. Found: '" +
                objectToString(arrayOfStreamIds) +
                "'");
    }
    const arrayOfCleanStreamIds: StreamId[] = [];
    for (const item of arrayOfStreamIds) {
      if (typeof item !== 'string') {
        throw new Error("Error in 'streams' parameter[" +
                    objectToString(arrayOfQueries) +
                    '] all items of ' +
                    objectToString(arrayOfStreamIds) +
                    ' must be streamIds. Found: ' +
                    objectToString(item));
      }
      if (item === '#*') {
        throw new Error("Error in 'streams' parameter '" +
                    objectToString(arrayOfQueries) +
                    ', "#*" is not valid.');
      }
      const forbiddenChar = findForbiddenChar(item);
      if (forbiddenChar != null) {
        throw new Error("Error in 'streams' parameter '" +
                    objectToString(arrayOfQueries) +
                    "' forbidden character '" +
                    forbiddenChar +
                    "' in streamId '" +
                    item +
                    "'.");
      }
      if (hasMalformedStorePrefix(item)) {
        throw new Error("Error in 'streams' parameter '" +
                    objectToString(arrayOfQueries) +
                    "' malformed store prefix in streamId '" +
                    item +
                    "': expected ':<store>:<streamId>'.");
      }
      const cleanStreamid = validateAndAttachStore(item);
      // The `*` rules apply to the parsed id, so a store root (`:local:`,
      // `:<store>:`), which stands for `*` in its store, follows them too.
      if (property !== 'any' && cleanStreamid === '*') {
        throw new Error("Error in 'streams' parameter[" +
                    objectToString(arrayOfQueries) +
                    "] only 'any' can contain '*' : " +
                    objectToString(arrayOfStreamIds));
      }
      if (property === 'any' && cleanStreamid === '*') {
        hasAnyStar = true;
        if (arrayOfStreamIds.length > 1) {
          throw new Error("Error in 'streams' parameter[" +
                        objectToString(arrayOfQueries) +
                        "] '*' cannot be mixed with other streamIds in 'any': " +
                        objectToString(arrayOfStreamIds));
        }
      }
      arrayOfCleanStreamIds.push(cleanStreamid);
      (streamQuery as Record<string, unknown>)[property] = arrayOfCleanStreamIds;
    }
  }
  if (hasAnyStar && streamQuery.all != null) {
    throw new Error("Error in 'streams' parameter[" +
            objectToString(streamQuery) +
            "] {any: '*'} cannot be mixed with 'all': " +
            objectToString(arrayOfQueries));
  }
}
function uniqueStreamIds (arrayOfStreamiIs: StreamId[]): StreamId[] {
  return [...new Set(arrayOfStreamiIs)];
}
export const expandAndTransformStreamQueries = async function expandAndTransformStreamQueries (streamQueries: StreamQueryLike[], expandStream: ExpandStreamFn) {
  async function expandSet (streamIds: StreamId[], storeId: string, excludedIds: StreamId[] = [], opts?: ExpandOptions): Promise<StreamId[]> {
    const expandedSet = new Set<StreamId>(); // use a Set to avoid duplicate entries;
    for (const streamId of streamIds) {
      // skip streamId presents in exluded set
      if (!excludedIds.includes(streamId)) {
        (await expandStream(streamId, storeId, excludedIds, opts)).forEach((item: StreamId) => expandedSet.add(item));
      }
    }
    return Array.from(expandedSet);
  }
  const res: ExpandedQuery[] = [];
  for (const streamQuery of streamQueries) {
    const expandedQuery = await expandAndTransformStreamQuery(streamQuery, expandSet);
    if (expandedQuery) { res.push(expandedQuery); }
  }
  return res;
};
async function expandAndTransformStreamQuery (streamQuery: StreamQueryLike, expandSet: ExpandSetFn): Promise<ExpandedQuery | null> {
  const res: ExpandedQuery = { storeId: streamQuery.storeId };
  // any: the only part checked against the access's permissions, the `all`
  // and `not` parts only narrow it. When it resolves to no stream (each id
  // trashed, or also named in `not`), or is absent, the query matches
  // nothing: keeping its `all` part alone would read streams the access was
  // never checked for.
  if (streamQuery.any == null) { return null; }
  const expandedAny = await expandSet(streamQuery.any, streamQuery.storeId!, streamQuery.not);
  if (expandedAny.length === 0) { return null; }
  res.any = uniqueStreamIds(expandedAny);
  // all: every entry must hold. An entry that resolves to no stream (unknown,
  // or excluded by `not`) cannot hold, so the whole query matches nothing;
  // dropping the entry would widen the query instead.
  if (streamQuery.all) {
    for (const streamId of streamQuery.all) {
      const expandedSet = await expandSet([streamId], streamQuery.storeId!, streamQuery.not);
      if (expandedSet.length === 0) { return null; }
      if (!res.and) { res.and = []; }
      res.and.push({ any: uniqueStreamIds(expandedSet) });
    }
  }
  // not: expanded with trashed streams included, so an excluded stream (or
  // one of its descendants) keeps excluding its events once it is trashed.
  if (streamQuery.not) {
    const not: StreamId[] = [];
    for (const streamId of streamQuery.not) {
      const expandedSet = await expandSet([streamId], streamQuery.storeId!, streamQuery.any, { includeTrashed: true });
      if (expandedSet.length === 0) { continue; } // escape
      not.push(...expandedSet);
    }
    if (not.length > 0) {
      if (!res.and) { res.and = []; }
      res.and.push({ not: uniqueStreamIds(not) });
    }
  }
  return res;
}
// ------------------------ helpers ----------------------------------//
/**
 * A stream id starting with the store marker must name a store between two
 * markers: `:abc` (no closing marker) and `::x` (empty store) name none.
 */
function hasMalformedStorePrefix (streamId: StreamId): boolean {
  if (!streamId.startsWith(':')) return false;
  const endMarkerIndex = streamId.indexOf(':', 1);
  return endMarkerIndex === -1 || endMarkerIndex === 1;
}
/**
 * for nice error message with clear query content
 */
function objectToString (object: unknown) {
  return util.inspect(object, { depth: 5 });
}
