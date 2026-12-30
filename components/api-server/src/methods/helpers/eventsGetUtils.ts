/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodNext } from '../_types.ts';
import type { Readable as ReadableStream } from 'node:stream';
const require = createRequire(import.meta.url);
/**
 * Helpers used by the events.get method (stream-query coercion, defaults, …).
 */
const streamsQueryUtils = require('./streamsQueryUtils.ts');
const timestamp = require('unix-timestamp');
const errors = require('errors').factory;
const { getMall, storeDataUtils } = require('mall');
const { treeUtils } = require('utils');
const utils = require('utils');
const { Readable, Transform } = require('stream');
const SetFileReadTokenStream = require('../streams/SetFileReadTokenStream.ts').default;
const { redactForRead: redactSharedSecret, contentQueryRefusal: sharedSecretsContentQueryRefusal } = require('shared-secrets') as {
  redactForRead: <T>(event: T) => T;
  contentQueryRefusal: (queries: unknown, conditions: unknown, errorsFactory: unknown) => Error | null;
};
const accountStreams = require('business/src/system-streams/index.ts');
// Stream regions: one table, declared by the owning modules, consulted by every
// read path. Hidden regions (plugin-internal subtrees, a cross-account control
// credential among their records) never answer a client read; named-only
// regions (the shared-secrets namespace, the emails container) never answer a
// wildcard read, and each keeps its per-access rule.
const hiddenRegions = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');
const { isComputableStreamId } = require('business/src/accesses/computableEventIds.ts') as typeof import('business/src/accesses/computableEventIds.ts');
const cmc = require('cmc');
const integrity = require('business/src/integrity/index.ts').default;
const { getLogger, ready } = require('@pryv/boiler');

type AccessLike = {
  canGetEventsOnStream: (streamId: string, storeId: string | undefined) => Promise<boolean> | boolean;
  canListStream: (streamId: string) => Promise<boolean> | boolean;
  getStoresPermissions: (storeId: string | undefined) => Array<{ streamId: string }>;
  getForcedStreamsGetEventsStreamIds: (storeId: string | undefined) => string[];
  getForbiddenGetEventsStreamIds: (storeId: string | undefined) => string[];
  isPersonal: () => boolean;
  isManagedStreamWithheld: (streamId: string) => Promise<boolean>;
  clientData?: unknown;
  id?: string;
  token?: string;
  getStoreIdsWithPermissions: () => string[];
};
type MethodContext = {
  user: { id: string };
  access: AccessLike;
  tracing: { startSpan (n: string): void; finishSpan (n: string): void };
  acceptStreamsQueryNonStringified?: boolean;
  streamForStreamId: (streamId: string, storeId: string | undefined) => Promise<unknown>;
  [k: string]: unknown;
};
type ResultBag = Record<string, unknown> & { addToConcatArrayStream: (key: string, stream: unknown) => void; closeConcatArrayStream: (key: string) => void; events?: unknown[] };
type MallLike = {
  streams: { get: (userId: string, query: Record<string, unknown>) => Promise<Array<{ id: string; trashed?: boolean; [k: string]: unknown }>> };
  events: {
    getWithParamsByStore: (userId: string, params: Record<string, unknown>) => Promise<Array<{ time: number; attachments?: Array<{ id: string; readToken?: string }>; [k: string]: unknown }>>;
    generateStreamsWithParamsByStore: (userId: string, params: Record<string, unknown>, cb: (storeSettings: unknown, stream: ReadableStream) => void) => Promise<unknown>;
    getContentQuerySupportError: (storeId: string, params: unknown) => string | null;
  };
};

let mall: MallLike;
let configGet: (key: string) => unknown = () => undefined;

const { finished } = require('node:stream');
const { acquireCallSlotWaiting, readAuditReadLimit, readAuditReadWaitMs } = require('../../callLimits.ts');
const AUDIT_STORE_ID = '_audit';
const { MANAGED_STORE_ID } = require('business/src/accesses/managedStorePolicy.ts');

const { validateAndNormalizeConditions } = require('storages/shared/contentQueryConditions.ts');

// `mergeSortedStreams` is exported for its unit tests only.
export { init, applyDefaultsForRetrieval, coerceStreamsParam, scrubHiddenStreamIds, coerceAndValidateContentQueryParams, validateContentQueryStores, validateStreamsQueriesAndSetStore, transformArrayOfStringsToStreamsQuery, streamQueryCheckPermissionsAndReplaceStars, streamQueryAddForcedAndForbiddenStreams, streamQueryExpandStreams, streamQueryAddHiddenStreams, refuseSharedSecretContentConditions, findEventsFromStore, mergeSortedStreams };

/**
 * Reject content/clientData conditions aimed at stores whose
 * `DataStore.supports` declaration does not cover them: they would
 * otherwise return silently-unfiltered results. Per-store support is
 * announced to clients in the store root stream's clientData.
 * Must run after `validateStreamsQueriesAndSetStore` (storeIds resolved).
 */
function validateContentQueryStores (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  if (params.content == null && params.clientData == null) return next();
  const streamQueries = (params.arrayOfStreamQueriesWithStoreId ?? []) as Array<{ storeId?: string }>;
  for (const streamQuery of streamQueries) {
    const storeId = streamQuery.storeId;
    if (storeId == null) continue;
    const detail = mall.events.getContentQuerySupportError(storeId, params);
    if (detail != null) {
      return next(errors.invalidOperation(detail));
    }
  }
  next();
}
/**
 *  # Stream Query Flow
 *  1. coerceStreamsParam:
 *    - transform "stringified" `streams` by parsing JSON object
 *    - a single value (id or query) is wrapped in an array
 *    then scrubHiddenStreamIds drops the ids of hidden regions the query names,
 *    and applyDefaultsForRetrieval changes a null `streams` to `[{any: ['*']}]`
 *
 *  2. transformArrayOfStringsToStreamsQuery:
 *    For backwardCompatibility with older streams parameter ['A', 'B'], grouped per store
 *    - `streams: ['A', 'B', ':_audit:C']` => `streams: [{any: ['A', 'B']}, {any: [':_audit:C']}]`
 *
 *  3. validateStreamsQueriesAndSetStore:
 *    - Check syntax and add storeId
 *      `streams: [{any: ['A']}, {any: [':_audit:B']}]` => `streams: [{any: ['A'], storeId: 'local'}, {any: ['B'], storeId: '_audit'}]`
 *
 *  4. streamQueryCheckPermissionsAndReplaceStars:
 *    For `stream.any`ONLY ! (we don't have to check NOT and ALL query as they only reduce scope)
 *    - check if stream exists and if has "read" access
 *    - If "stream.any" contains "*": kept when the access can read "*" (a personal access also gets
 *      an account store `*` query), else replaced by the permission streams the access can read, those
 *      of hidden regions left out unless the region's read exception admits the access (on
 *      the local store, plus a query per other store it holds read permissions on, audit and
 *      managed stores excepted)
 *
 *  5. streamQueryAddForcedAndForbiddenStreams
 *    - Add to streams query `all` streams declared as "forced"
 *    - Add to streams query `not` streams that must not be exposed permissions => with level = "none",
 *      the hidden region roots (local store), the named-only region roots (shared secrets,
 *      emails: local `*` queries), and for a non-personal access the account root and the
 *      roots of the named-only regions it reaches nothing of (emails; local store); then the
 *      ids a hidden or named-only region withholds from the access are dropped from `any` (an
 *      `all` entry naming one makes the query match nothing), fail-closed
 *
 *  6. streamQueryExpandStreams
 *    - Each "streamId" of the queries is "expanded" (i.e. transformed in an array of streamId that includes the streams and it's chidlren)
 *    - Do not expand streams whose id is followed by a `!` (a.k.a. "do not expand" marker)
 *
 *    - A callBack `expandStreamInContext` is used to link the expand process and the "store"
 *      This callBack is designed to be optimized on a Per-Store basis The current implementation is generic
 *      - If streamId is followed by the "do not expand" marker (`!`) just return the bare streamId
 *      - It queries the stores with and standard `store.streams.get({id: streamId, exludedIds: [....]})`
 *        and return an array of streams.
 *
 *    - streamsQueryUtils.expandAndTransformStreamQueries
 *      Is in charge of handling 'any', 'all' and 'not' "expand" process
 *
 *      - "any" is expanded first excluding streamIds in "not"
 *          => The result is kept in `any`
 *      - "all" is expanded in second excluding streamIds in "not"
 *          `all` is tranformed and each "expansion" is kept in `and: [{any: ,..}]`
 *          example: `{all: ['A', 'B']}` => `{and: [{any: [...expand('A')]}, {any: [...expand('B')]}]}`
 *          an entry that expands to nothing makes the whole query match nothing (dropped)
 *      - "not" is expanded in third (trashed streams included) and added to `and` -- !! we exclude streamIds that are in 'any' as some authorization might have been given on child now expanded
 *          example: `{all: ['A'], not['B', 'C']}` =>  `{and: [{any: [...expand('A')]}, {not: [...expand('B')...expand('C')]}]}
 *    - queries left with no inclusion (`any` or `and`) are deleted
 *
 *  7. streamQueryAddHiddenStreams
 *    - Add `{not: <hidden account streams>}` to local and account store queries
 *    - Unless `state` is "all" or "trashed", add `{not: <trashed root streams>}` to `*` queries
 *
 *  8. refuseSharedSecretContentConditions, then findEventsFromStore (one params copy per store)
 *    - One store (the account and local stores count as one): that store's sorted stream as is
 *    - Several stores: one sequence sorted by time across them, `skip` and `limit` applied to
 *      it (each store is asked for its first skip + limit events); ties: account and local
 *      stores first, then the other stores in the order the query first names them
 */
/**
 * Coerce + validate the `content` / `clientData` condition parameters.
 * GET requests carry them as stringified JSON (same convention as `streams`);
 * batch calls as native arrays. Normalized conditions replace the raw value.
 */
function coerceAndValidateContentQueryParams (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  for (const field of ['content', 'clientData'] as const) {
    let raw = params[field];
    if (raw == null) continue;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (e) {
        return next(errors.invalidParametersFormat(`Invalid '${field}' parameter: not valid JSON.`, field));
      }
    }
    try {
      params[field] = validateAndNormalizeConditions(raw, field);
    } catch (e) {
      return next(errors.invalidParametersFormat((e as Error).message, field));
    }
  }
  next();
}

function coerceStreamsParam (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  if (params.streams == null) {
    return next();
  }
  if (!context.acceptStreamsQueryNonStringified) {
    if (isStringifiedJSON(params.streams)) {
      try {
        params.streams = parseStreamsParams(params.streams);
      } catch (e) {
        return next(e);
      }
    } else if (isStringOrArrayOfStrings(params.streams)) {
      // good, do nothing
    } else {
      return next(errors.invalidRequestStructure('Invalid "streams" parameter. It should be an array of streamIds or JSON logical query.'));
    }
  } else {
    if (isStringifiedJSON(params.streams)) {
      try {
        params.streams = parseStreamsParams(params.streams);
      } catch (e) {
        return next(e);
      }
    } else {
      // good, do nothing
    }
  }
  // Transform object or string to Array (null/undefined returned early above)
  if (!Array.isArray(params.streams)) {
    params.streams = [params.streams!];
  }
  next();
  function parseStreamsParams (input: unknown) {
    try {
      return JSON.parse(input as string);
    } catch (e) {
      throw errors.invalidRequestStructure('Invalid "streams" parameter. It should be an array of streamIds or JSON logical query. Error while parsing JSON ' +
                e, input);
    }
  }
  /**
   * we detect if it's JSON by looking at first char.
   * Note: since RFC 7159 JSON can also starts with ", true, false or number - this does not apply in this case.
   */
  function isStringifiedJSON (input: unknown) {
    return typeof input === 'string' && ['[', '{'].includes(input.substr(0, 1));
  }
  function isStringOrArrayOfStrings (input: unknown) {
    if (typeof input === 'string') { return true; }
    if (!Array.isArray(input)) { return false; }
    for (const item of input) {
      if (typeof item !== 'string') { return false; }
    }
    return true;
  }
}
/**
 * Drop the ids of hidden regions (see business/src/streams/hiddenRegions.ts)
 * that `params.streams` names: a bare id, a `{ streamId }` object, or an id
 * in the `any` / `all` / `not` lists of a logical query (scrubbed in place).
 * The query then answers as if the id had not been named, for every access:
 * naming a hidden stream never reads it and never tells whether it exists.
 * `*` is left alone: what an expansion reaches is excluded later
 * (streamQueryAddForcedAndForbiddenStreams).
 *
 * MUST run after `coerceStreamsParam`, which turns a single-value
 * `streams=<id>` into an array: placed before it, a bare string would slip
 * past the array filter.
 */
function scrubHiddenStreamIds (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  if (params == null || !Array.isArray(params.streams)) return next();
  // An id with the do-not-expand marker (`<id>!`) names the stream too.
  const isHidden = hiddenRegions.namesHiddenStream;
  const scrubList = (list: unknown): unknown => Array.isArray(list) ? list.filter((id) => !(typeof id === 'string' && isHidden(id))) : list;
  params.streams = (params.streams as Array<string | Record<string, unknown>>).filter((s) => {
    if (typeof s === 'string') return !isHidden(s);
    if (s != null && typeof s === 'object') {
      if (typeof s.streamId === 'string' && isHidden(s.streamId)) return false;
      // An `all` entry naming a hidden stream cannot hold: the query matches
      // nothing (dropped), as an `all` entry that resolves to no stream does.
      if (Array.isArray(s.all) && s.all.some((id) => typeof id === 'string' && isHidden(id))) return false;
      const namedAny = Array.isArray(s.any) && s.any.length > 0;
      if (s.any !== undefined) s.any = scrubList(s.any);
      if (s.all !== undefined) s.all = scrubList(s.all);
      if (s.not !== undefined) s.not = scrubList(s.not);
      // A query whose `any` named hidden ids only matches nothing: dropped, as
      // a bare hidden id is (an empty `any` would be refused as malformed).
      if (namedAny && Array.isArray(s.any) && s.any.length === 0) return false;
    }
    return true;
  });
  next();
}
async function applyDefaultsForRetrieval (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  params.streams ??= [{ any: ['*'] }];
  params.types ??= null;
  params.fromTime ??= null;
  params.toTime ??= null;
  params.sortAscending ??= false;
  params.skip ??= null;
  params.limit ??= null;
  params.state ??= 'default';
  params.modifiedSince ??= null;
  params.includeDeletions ??= false;
  if (params.fromTime == null && params.toTime != null) {
    params.fromTime = timestamp.add(params.toTime, -24 * 60 * 60);
  }
  if (params.fromTime != null && params.toTime == null) {
    params.toTime = timestamp.now();
  }
  if (params.fromTime == null &&
        params.toTime == null &&
        params.limit == null) {
    // limit to 20 items by default
    params.limit = 20;
  }
  next();
}
function transformArrayOfStringsToStreamsQuery (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  try {
    params.arrayOfStreamQueries =
            streamsQueryUtils.transformArrayOfStringsToStreamsQuery(params.streams);
  } catch (e) {
    return next(errors.invalidRequestStructure(e, params.streams));
  }
  next();
}
function validateStreamsQueriesAndSetStore (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  try {
    streamsQueryUtils.validateStreamsQueriesAndSetStore(params.arrayOfStreamQueries);
    params.arrayOfStreamQueriesWithStoreId = params.arrayOfStreamQueries;
  } catch (e) {
    return next(errors.invalidRequestStructure('Initial filtering: ' + e, params.streams));
  }
  next();
}
// the two tasks are joined as '*' replaced have their permissions checked
async function streamQueryCheckPermissionsAndReplaceStars (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  context.tracing.startSpan('streamQueries');
  const unAuthorizedStreamIds: string[] = [];
  const unAccessibleStreamIds: string[] = [];
  // A reserved CMC stream (e.g. `:_cmc:inbox`) removed after the plugin's
  // per-process memo said the tree exists: recreated once, read again (never
  // for an account that is gone or being erased). Built on the first miss
  // only: the normal path touches nothing.
  let recoverReservedStreamCheck: ((streamId: unknown) => Promise<boolean>) | null = null;
  async function recoverReservedStream (streamId: string): Promise<boolean> {
    const userId = context.user?.id;
    if (userId == null || !cmc.isReservedTreeStreamId(streamId)) return false;
    try {
      recoverReservedStreamCheck ??= cmc.reservedStreamRecovery(
        require('./cmcMall.ts').cmcReservedRecoveryDeps(mall, getLogger('cmc:reserved-parents')), userId) as (streamId: unknown) => Promise<boolean>;
      return await recoverReservedStreamCheck(streamId);
    } catch (err) {
      // The stream is then reported missing, as before.
      getLogger('cmc:reserved-parents').warn('cmc reserved parents not recreated: ' + (err as Error)?.message);
      return false;
    }
  }
  async function streamExistsAndCanGetEventsOnStream (streamId: string, storeId: string | undefined, unAuthorizedStreamIds: string[], unAccessibleStreamIds: string[]) {
    const cleanStreamId = hasDoNotExpandMarker(streamId)
      ? stripDoNotExpandMarker(streamId)
      : streamId;
    // A managed stream withheld from this access is answered as an absent
    // one, whether it exists or not (no existence oracle).
    if (storeId === MANAGED_STORE_ID && await context.access.isManagedStreamWithheld(storeDataUtils.getFullItemId(storeId, cleanStreamId))) {
      unAccessibleStreamIds.push(cleanStreamId);
      return;
    }
    // A stream an `own-substream` region refuses to this access (another
    // access's shared-secret substream, the namespace root) is refused on its
    // id, before the lookup, whether it exists or not: the answer never tells
    // whether another access has created a shared secret.
    if (storeId === storeDataUtils.LocalStoreId && hiddenRegions.namedRegionGrant(context.access, cleanStreamId) === false) {
      unAuthorizedStreamIds.push(cleanStreamId);
      return;
    }
    let stream = await context.streamForStreamId(cleanStreamId, storeId);
    if (stream == null && storeId === storeDataUtils.LocalStoreId && await recoverReservedStream(cleanStreamId)) {
      stream = await context.streamForStreamId(cleanStreamId, storeId);
    }
    if (stream == null) {
      unAccessibleStreamIds.push(cleanStreamId);
      return;
    }
    if (!(await context.access.canGetEventsOnStream(cleanStreamId, storeId))) {
      // A stream id a caller can compute (a CMC channel, named after a
      // counterparty) that this access cannot list either is answered as an
      // absent one: a refusal would tell that it exists. An access that lists
      // it (`create-only`) knows it exists and keeps the refusal.
      if (storeId === storeDataUtils.LocalStoreId && isComputableStreamId(cleanStreamId) &&
          !(await context.access.canListStream(cleanStreamId))) {
        unAccessibleStreamIds.push(cleanStreamId);
      } else {
        unAuthorizedStreamIds.push(cleanStreamId);
      }
    }
  }
  const additionalStoreQueries: StreamQueryItem[] = [];
  for (const streamQuery of params.arrayOfStreamQueriesWithStoreId) {
    // ------------ "*" case
    if (streamQuery.any && streamQuery.any.includes('*')) {
      if (await context.access.canGetEventsOnStream('*', streamQuery.storeId)) {
        // Personal access with '*' on local store: also query account store.
        // Only there: for any other access the account streams are locked
        // under '*', so the query must not rest on that lock to return nothing.
        if (streamQuery.storeId === storeDataUtils.LocalStoreId && context.access.isPersonal()) {
          additionalStoreQueries.push({ any: ['*'], storeId: storeDataUtils.AccountStoreId });
        }
        continue;
      } // We can keep star
      // replace any by allowed streams for reading
      const canReadStreamIds: string[] = [];
      for (const streamPermission of context.access.getStoresPermissions(streamQuery.storeId)) {
        // A permission never shows a hidden stream (hidden regions are local-store
        // subtrees): skipped unless the region's read exception admits this
        // access for it (a CMC capability reading its own offer).
        if (streamQuery.storeId === storeDataUtils.LocalStoreId &&
            hiddenRegions.isHiddenFrom(context.access, streamPermission.streamId)) continue;
        if (await context.access.canGetEventsOnStream(streamPermission.streamId, streamQuery.storeId)) {
          canReadStreamIds.push(streamPermission.streamId);
        }
      }
      streamQuery.any = canReadStreamIds;
      // For limited accesses on local store, also create queries for the account
      // store (account events are stored locally but routed via account permissions,
      // e.g. :system:email). Only applies to local store star queries: explicit
      // queries to other stores (like :_audit:) should not leak into unrelated stores.
      if (streamQuery.storeId !== storeDataUtils.LocalStoreId) continue;
      // The stores this access holds entries on (with those of its managing
      // access when it is limited by one: candidates, judged one by one).
      for (const otherStoreId of context.access.getStoreIdsWithPermissions()) {
        if (otherStoreId === streamQuery.storeId) continue;
        if (params.arrayOfStreamQueriesWithStoreId.some((q: StreamQueryItem) => q.storeId === otherStoreId)) continue;
        // Skip audit store: audit events should only appear via explicit :_audit: queries
        if (otherStoreId === '_audit') continue;
        // Same for the managed store (high-volume platform records): explicit :_managed: queries only
        if (otherStoreId === MANAGED_STORE_ID) continue;
        const otherStreamIds: string[] = [];
        for (const perm of context.access.getStoresPermissions(otherStoreId)) {
          if (await context.access.canGetEventsOnStream(perm.streamId, otherStoreId)) {
            otherStreamIds.push(perm.streamId);
          }
        }
        if (otherStreamIds.length > 0) {
          additionalStoreQueries.push({ any: otherStreamIds, storeId: otherStoreId });
        }
      }
    } else {
      // ------------ All other cases
      /**
       * ! we don't have to check for permissions on 'all' or 'not' as long there is at least one 'any' authorized.
       */
      if (streamQuery?.any?.length === 0) {
        return next(errors.invalidRequestStructure('streamQueries must have a valid {any: [...]} component'));
      }
      for (const streamId of streamQuery.any as string[]) {
        await streamExistsAndCanGetEventsOnStream(streamId, streamQuery.storeId, unAuthorizedStreamIds, unAccessibleStreamIds);
      }
    }
  }
  // Append queries for other stores discovered during '*' expansion (limited accesses)
  if (additionalStoreQueries.length > 0) {
    params.arrayOfStreamQueriesWithStoreId.push(...additionalStoreQueries);
  }
  if (unAuthorizedStreamIds.length > 0) {
    context.tracing.finishSpan('streamQueries');
    return next(errors.forbidden('stream [' +
            unAuthorizedStreamIds[0] +
            '] has not sufficent permission to get events'));
  }
  if (unAccessibleStreamIds.length > 0) {
    context.tracing.finishSpan('streamQueries');
    return next(errors.unknownReferencedResource('stream' + (unAccessibleStreamIds.length > 1 ? 's' : ''), 'streams', unAccessibleStreamIds));
  }
  next();
}
/**
 * Append the ids not already present in `target` (in place, order preserved).
 */
function pushUnique<T> (target: T[], ids: readonly T[]): void {
  for (const id of ids) {
    if (!target.includes(id)) target.push(id);
  }
}
/**
 * Add the access's "forced" streams (`all`) and "none" streams (`not`) from permissions, and the
 * `not` exclusions of the stream regions (business/src/streams/hiddenRegions.ts: named-only and
 * hidden) and of the (non-personal) account root.
 */
function streamQueryAddForcedAndForbiddenStreams (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  for (const streamQuery of params.arrayOfStreamQueriesWithStoreId) {
    // ------------ ALL --------------- //
    // add forced Streams if exists
    const forcedStreamIds = context.access.getForcedStreamsGetEventsStreamIds(streamQuery.storeId);
    if (forcedStreamIds?.length > 0) {
      if (streamQuery.all == null) { streamQuery.all = []; }
      // caller-supplied ids may already name some forced ids
      pushUnique(streamQuery.all, forcedStreamIds);
    }
    // Named-only regions never answer a wildcard query, for any access: they
    // surface only when their stream is named explicitly. A broad "give me
    // everything" must not sweep up one-time shared secrets (credentials that
    // exist to be redeemed once and forgotten) nor the verified / pending
    // status of the account's addresses (the emails container). Excluded here,
    // BEFORE stream expansion, so the whole subtree goes with the root; the
    // account-stream exclusions below can sit after expansion only because
    // those ids are flat.
    // Local store only: the regions exist nowhere else, so adding them to an
    // external store's query would expand a stream that store has never heard
    // of. Same gating as the account-stream exclusion below.
    if (streamQuery.storeId === storeDataUtils.LocalStoreId &&
        streamQuery.any != null && streamQuery.any.includes('*')) {
      if (streamQuery.not == null) { streamQuery.not = []; }
      pushUnique(streamQuery.not, hiddenRegions.wildcardExcludedRoots());
    }
    // Hidden regions never answer a client read, whatever the query names:
    // `*`, a parent such as `:_delegation:` / `:_cmc:` (whose expansion would
    // otherwise include the region), or a region root with the do-not-expand
    // marker. Ids that are themselves hidden were scrubbed earlier
    // (scrubHiddenStreamIds), so the exclusion of what an expansion reaches
    // sits here, for every local-store query and every token class. As a
    // `not` entry the root is pruned (with its subtree) from the inclusion
    // expansion AND becomes a NOT clause on the store query. A stream inside a
    // region that the star replacement kept (a CMC capability access reading
    // its offer stream) keeps working: the `not` expansion leaves out the ids
    // named by `any`. The plugins reach their own subtrees via the data-access
    // layer, so this narrows only client-facing reads.
    if (streamQuery.storeId === storeDataUtils.LocalStoreId) {
      if (streamQuery.not == null) { streamQuery.not = []; }
      pushUnique(streamQuery.not, hiddenRegions.hiddenRegionRoots());
      // Fail closed: the expansion leaves out of the `not` exclusion every id
      // named in `any`, so an id of a region that reached `any` by any path
      // (scrubHiddenStreamIds drops the named ones, the star replacement skips
      // the granted ones) would be read. Dropped here again, unless the
      // region's read exception admits this access (a capability's offer);
      // an `all` entry naming one makes the query match nothing.
      const hiddenFromAccess = (id: unknown) => hiddenRegions.namesStreamHiddenFrom(context.access, id);
      if (Array.isArray(streamQuery.all) && streamQuery.all.some(hiddenFromAccess)) {
        streamQuery.any = [];
      } else if (Array.isArray(streamQuery.any) && streamQuery.any.some(hiddenFromAccess)) {
        streamQuery.any = streamQuery.any.filter((id) => !hiddenFromAccess(id));
      }
      // The same fail-closed drop for the named-only regions: a stream they
      // withhold from this access (anything of the emails container, another
      // access's shared-secret substream) that reached `any` (the permissions
      // answered for it: a `none` region leaves them alone, so a named query
      // answers an empty list) is dropped, whatever it is below the region's
      // root, which the `not` root alone would not exclude once named in
      // `any`; an `all` entry naming one makes the query match nothing.
      const withheldFromAccess = (id: unknown) => typeof id === 'string' &&
        hiddenRegions.isNamedStreamWithheldFrom(context.access, hasDoNotExpandMarker(id) ? stripDoNotExpandMarker(id) : id);
      if (Array.isArray(streamQuery.all) && streamQuery.all.some(withheldFromAccess)) {
        streamQuery.any = [];
      } else if (Array.isArray(streamQuery.any) && streamQuery.any.some(withheldFromAccess)) {
        streamQuery.any = streamQuery.any.filter((id) => !withheldFromAccess(id));
      }
    }

    // ------------- NOT ------------- //
    const forbiddenStreamIds = context.access.getForbiddenGetEventsStreamIds(streamQuery.storeId);
    if (forbiddenStreamIds?.length > 0) {
      if (streamQuery.not == null) { streamQuery.not = []; }
      // caller-supplied ids (or the wildcard exclusions above) may already name some forbidden ids
      pushUnique(streamQuery.not, forbiddenStreamIds);
    }
    // For non-personal local store queries, exclude account streams root.
    // Account events are gated by account store permissions, so a local
    // store query must not reach them. The root exclusion propagates through
    // stream expansion to exclude all children.
    if (streamQuery.storeId === storeDataUtils.LocalStoreId && !context.access.isPersonal()) {
      if (streamQuery.not == null) { streamQuery.not = []; }
      // The named-only regions this access reaches nothing of (the emails
      // container: account PII, addresses and verification state). Like the
      // account root, a non-personal token never reads them, not even by
      // naming them (the wildcard exclusion above only covers `any:['*']`).
      // Personal tokens keep their explicit-name access.
      pushUnique(streamQuery.not, [accountStreams.STREAM_ID_ACCOUNT, ...hiddenRegions.namedRootsOutOfReach(context.access)]);
    }
  }
  next();
}
async function streamQueryExpandStreams (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  // Breach-scope: detect a surviving `*` BEFORE expansion destroys it. At this
  // point permission-substitution has already replaced `*` for limited accesses,
  // so a remaining `*` genuinely means "every stream this access can read".
  const scopedWildcard = Array.isArray(params.arrayOfStreamQueriesWithStoreId)
    ? params.arrayOfStreamQueriesWithStoreId.some((q: { any?: unknown }) => Array.isArray(q.any) && q.any.includes('*'))
    : false;
  try {
    params.arrayOfStreamQueriesWithStoreId =
            await streamsQueryUtils.expandAndTransformStreamQueries(params.arrayOfStreamQueriesWithStoreId, expandStreamInContext);
  } catch (e) {
    // The error goes to the method chain, which logs it with the request.
    getLogger('methods:events-get').debug('stream query expansion failed', e);
    context.tracing.finishSpan('streamQueries');
    return next(e);
  }
  // delete streamQueries with no inclusions
  params.arrayOfStreamQueriesWithStoreId =
        params.arrayOfStreamQueriesWithStoreId.filter((streamQuery: { any?: unknown; and?: unknown }) => streamQuery.any != null || streamQuery.and != null);
  // Breach-scope: capture the streams this read is SCOPED to (resolved `any`
  // inclusions only; `and`/`not` clauses merely narrow the result).
  captureAuditScopedStreams(context, params.arrayOfStreamQueriesWithStoreId, scopedWildcard);
  context.tracing.finishSpan('streamQueries');
  next();
  async function expandStreamInContext (streamId: string, storeId: string, excludedIds: string[], opts?: { includeTrashed?: boolean }) {
    if (hasDoNotExpandMarker(streamId)) {
      return [stripDoNotExpandMarker(streamId)];
    }
    const query = {
      id: streamId,
      storeId,
      includeTrashed: opts?.includeTrashed ?? (params.state === 'all' || params.state === 'trashed'),
      childrenDepth: -1,
      excludedIds,
      hideStoreRoots: true
    };
    const tree = await mall.streams.get(context.user.id, query);
    // collect streamIds
    const resultWithPrefix = treeUtils.collectPluck(tree, 'id');
    // remove storePrefix
    const result = resultWithPrefix.map((fullStreamId: string) => storeDataUtils.parseStoreIdAndStoreItemId(fullStreamId)[1]);
    return result;
  }
}
// Breach-scope: max concrete stream ids stored on an audit row; beyond this the
// list is capped but `scopedStreamCount` still carries the true total (never a
// silent truncation).
const AUDIT_SCOPED_STREAMS_CAP = 100;
/**
 * Record the streams a read was scoped to on `context`, for the audit row.
 * Unions the resolved `any` inclusions across every surviving query (never the
 * narrowing `and`/`not` clauses), re-prefixes non-local store ids to their wire
 * form (`:storeId:id`), and collapses a surviving `*` to the `['*']` sentinel.
 * `scopedStreamCount` is always the true resolved size (survives cap + sentinel).
 */
function captureAuditScopedStreams (context: MethodContext, queries: Array<{ any?: unknown; storeId?: string }>, scopedWildcard: boolean): void {
  const ids = new Set<string>();
  for (const q of (queries || [])) {
    if (!Array.isArray(q.any)) continue;
    const storeId = q.storeId ?? storeDataUtils.LocalStoreId;
    for (const id of q.any) {
      if (id === '*') continue; // sentinel handled below
      ids.add(storeDataUtils.getFullItemId(storeId, id));
    }
  }
  context.auditScopedStreamCount = ids.size;
  if (scopedWildcard) {
    context.auditScopedStreamIds = ['*'];
    return;
  }
  const arr = [...ids];
  context.auditScopedStreamIds = arr.length > AUDIT_SCOPED_STREAMS_CAP ? arr.slice(0, AUDIT_SCOPED_STREAMS_CAP) : arr;
}
function hasDoNotExpandMarker (streamId: string) {
  return streamId.endsWith('!');
}
/**
 * Warning: assumes (without checking) that the "do not expand" marker is present!
 */
function stripDoNotExpandMarker (streamIdWithDoNotExpandMarker: string) {
  return streamIdWithDoNotExpandMarker.slice(0, -1);
}
/**
 * A read that can reach shared-secret items (its expanded streams include a
 * namespace stream; `*` never does) may carry `content` conditions on the
 * readable metadata only. The store evaluates conditions on the stored row,
 * so a condition on the secret, the signature value or the key hash would
 * answer "listed or not" for each guess. Refused (not filtered) so that the
 * answer depends on the query alone. Runs after the expansion.
 */
function refuseSharedSecretContentConditions (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  const refusal = sharedSecretsContentQueryRefusal(params.arrayOfStreamQueriesWithStoreId, params.content, errors);
  next(refusal ?? undefined);
}
/**
 * Add the hidden account streams as a `not` clause to local and account store queries, and, unless
 * `state` is 'all' or 'trashed', the trashed root streams to `*` queries.
 */
async function streamQueryAddHiddenStreams (context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  // forbidden stream
  const forbiddenStreamIds = accountStreams.hiddenStreamIds;
  for (const streamQuery of params.arrayOfStreamQueriesWithStoreId) {
    if (streamQuery.storeId !== 'local' && streamQuery.storeId !== storeDataUtils.AccountStoreId) { continue; }
    if (streamQuery.and == null) { streamQuery.and = []; }
    streamQuery.and.push({ not: forbiddenStreamIds });
  }
  // trashed stream (it's enough to add only root streams, as they will expanded later on)
  if (params.state !== 'all' && params.state !== 'trashed') {
    // if query contains '*' make sure to not include Trashed root streams
    for (const streamQuery of params.arrayOfStreamQueriesWithStoreId) {
      if (streamQuery.any == null || !streamQuery.any.includes('*')) { continue; }
      // get trashed root streams from store
      const rootStreams = await mall.streams.get(context.user.id, {
        id: '*',
        storeId: streamQuery.storeId,
        childrenDepth: 0,
        includeTrashed: true,
        excludedIds: []
      });
      const trashedRootStreamsIds = rootStreams
        .filter((stream: { trashed?: boolean }) => stream.trashed)
        .map((stream: { id: string }) => stream.id);
      if (streamQuery.and == null) { streamQuery.and = []; }
      streamQuery.and.push({ not: trashedRootStreamsIds });
    }
  }
  next();
}
/**
 * - Create a copy of the params per store
 * - Add that store's stream queries to each of them
 * - Stream each store's events into `result.events`; the account store is read non-streaming and,
 *   when the local store is queried too, merged into its stream in order, skip and limit applied to
 *   the merged sequence (the local store then reads at most skip + limit events)
 * - With several stores, their streams are merged the same way into one sequence sorted by time
 *   (see readStoresMerged and mergeSortedStreams)
 */
// `secretOrGetter` accepts either a literal string (legacy shape) OR a
// 0-arg getter function. When a getter is passed, the value is resolved
// per-request from the live config singleton: config.set() and
// injectTestConfig() reach this api-register-time-bound callsite.
async function findEventsFromStore (secretOrGetter: string | (() => string), context: MethodContext, params: GetEventsParams, result: ResultBag, next: MethodNext) {
  const filesReadTokenSecret = typeof secretOrGetter === 'function' ? secretOrGetter() : secretOrGetter;
  // Breach-scope audit: initialise the delivered-record counter to 0 on ANY
  // read, so its absence on an audit row means "pre-fix / non-read" and 0 means
  // "read returned nothing". Streamed stores increment it as events flow;
  // materialised account-store branches add their length directly.
  context.auditRecordCount = 0;
  let openAuditCountStreams = 0;
  function countingStream (stream: ReadableStream): ReadableStream {
    openAuditCountStreams++;
    // At least one stream may not fully drain (client abort / store error): mark
    // potentially-incomplete until every counting stream reports _flush.
    context.auditRecordCountIncomplete = true;
    const counter = new Transform({
      objectMode: true,
      transform (event: unknown, _enc: unknown, cb: (e?: Error | null, v?: unknown) => void) {
        const prev = typeof context.auditRecordCount === 'number' ? context.auditRecordCount : 0;
        context.auditRecordCount = prev + 1;
        cb(null, event);
      },
      flush (cb: (e?: Error | null) => void) {
        openAuditCountStreams--;
        if (openAuditCountStreams === 0) context.auditRecordCountIncomplete = false;
        cb();
      }
    });
    // pipeThrough, not pipe: see the store-side wrap in MallUserEvents: this is
    // one of the boundaries that used to swallow an abort on its way to the
    // client-holding source.
    return utils.pipeThrough(stream, counter);
  }
  if (params.arrayOfStreamQueriesWithStoreId?.length === 0) {
    result.events = [];
    return next();
  }
  // in> params.fromTime = 2 params.streams = [{any: '*' storeId: 'local'}, {any: 'access-gasgsg', storeId: '_audit'}, {any: 'action-events.get', storeId: '_audit'}]
  // Per-store query params; the inner shape varies by store so this stays
  // wide. A tighter type lands when MallEvents getWithParamsByStore is typed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const paramsByStoreId: Record<string, any> = {};
  for (const streamQuery of params.arrayOfStreamQueriesWithStoreId) {
    const storeId = streamQuery.storeId;
    if (storeId == null) {
      throw new Error('Missing storeId' + params.arrayOfStreamQueriesWithStoreId);
    }
    if (paramsByStoreId[storeId] == null) {
      paramsByStoreId[storeId] = structuredClone(params); // copy the parameters
      paramsByStoreId[storeId].streams = []; // empty the stream query
    }
    delete streamQuery.storeId;
    paramsByStoreId[storeId].streams.push(streamQuery);
  }
  // out> paramsByStoreId = { local: {fromTime: 2, streams: [{any: '*}]}, _audit: {fromTime: 2, streams: [{any: 'access-gagsg'}, {any: 'action-events.get}]}
  // An event as this reader may see it, on the streamed and the merged paths
  // alike: a shared-secret item without its secret, signature value and key
  // hash; a chat's `sentBy` in the shape the group forwards to a counterparty,
  // never the member account of a group's copy.
  function forReader<T> (event: T): T {
    return cmc.chatEventForReader(context.access, redactSharedSecret(event));
  }
  /**
   * A store's events as this reader gets them: file read tokens set (when the
   * store asks for it) and `forReader` applied.
   */
  function decorate (storeSettings: unknown, eventsStream: ReadableStream): ReadableStream {
    const ss = storeSettings as { attachments?: { setFileReadToken?: boolean } } | null;
    let stream = eventsStream;
    if (ss?.attachments?.setFileReadToken) {
      stream = utils.pipeThrough(stream, new SetFileReadTokenStream({
        access: context.access,
        filesReadTokenSecret
      }));
    }
    return utils.pipeThrough(stream, new Transform({
      objectMode: true,
      transform (event: unknown, _enc: unknown, cb: (e?: Error | null, v?: unknown) => void) {
        cb(null, forReader(event));
      }
    }));
  }
  /**
   * Counts the events of `stream` as delivered and adds it to `result.events`.
   */
  function publish (stream: ReadableStream, onDone?: () => void) {
    const counted = countingStream(stream);
    // Read to its end, failed, or destroyed with the response.
    if (onDone != null) finished(counted, () => onDone());
    result.addToConcatArrayStream('events', counted);
  }
  /**
   * Will be called by "mall" for each store of events that need to be streamed to result
   */
  function addEventsStreamFromStore (storeSettings: unknown, eventsStream: ReadableStream, onDone?: () => void) {
    publish(decorate(storeSettings, eventsStream), onDone);
  }
  // A streamed audit read holds a client of the small audit read pool until it
  // has been read: one access runs at most limits.audit.maxConcurrentReadsPerAccess
  // of them at once; a read past it waits (limits.audit.maxReadWaitMs) for one
  // to finish. Taken before any read, so a refused call costs nothing.
  let releaseAuditSlot: (() => void) | null = null;
  if (paramsByStoreId[AUDIT_STORE_ID] != null && context.access?.id != null) {
    releaseAuditSlot = await acquireCallSlotWaiting('audit-read:' + context.access.id, readAuditReadLimit(configGet), readAuditReadWaitMs(configGet));
    if (releaseAuditSlot == null) {
      return next(errors.tooManyRequests('Too many audit reads of this access are in progress on this server. Please retry shortly.'));
    }
  }
  // Several stores (the account and local stores count as one, they are
  // merged together anyway): one sequence sorted by time across all of them.
  const accountStoreId = storeDataUtils.AccountStoreId;
  const localStoreId = storeDataUtils.LocalStoreId;
  const storeCount = Object.keys(paramsByStoreId).length -
    (paramsByStoreId[accountStoreId] != null && paramsByStoreId[localStoreId] != null ? 1 : 0);
  if (storeCount > 1) {
    try {
      await readStoresMerged();
    } catch (err) {
      releaseAuditSlot?.();
      throw err;
    }
    result.closeConcatArrayStream('events');
    return next();
  }
  try {
    await readAccountAndLocalStores();
  } catch (err) {
    releaseAuditSlot?.();
    throw err;
  }
  // Stream remaining stores (audit, etc.), one store at a time in order.
  try {
    for (const storeId of Object.keys(paramsByStoreId)) {
      const onDone = storeId === AUDIT_STORE_ID ? releaseAuditSlot ?? undefined : undefined;
      await mall.events.generateStreamsWithParamsByStore(context.user.id, { [storeId]: paramsByStoreId[storeId] },
        (storeSettings: unknown, stream: ReadableStream) => addEventsStreamFromStore(storeSettings, stream, onDone));
    }
  } catch (err) {
    releaseAuditSlot?.();
    throw err;
  }
  result.closeConcatArrayStream('events');
  return next();

  // When account store is included (from * queries), fetch its events non-streaming
  // and merge with local store results to respect global skip/limit.
  async function readAccountAndLocalStores () {
    if (paramsByStoreId[accountStoreId]) {
    // Fetch account events non-streaming (always a small set: < 10 account fields).
    // Remove skip/limit: account events are few and we apply global skip/limit after merge.
      const accountParams = paramsByStoreId[accountStoreId];
      const accountSkip = accountParams.skip || 0;
      const accountLimit = accountParams.limit;
      delete accountParams.skip;
      delete accountParams.limit;
      // API reads also get the derived account events (e.g. `verification/email`
      // next to the primary email); internal readers never ask for them.
      accountParams.includeDerived = true;
      const accountEvents = await mall.events.getWithParamsByStore(
        context.user.id, { [accountStoreId]: accountParams }
      );
      if (integrity.events.isActive) {
        for (const event of accountEvents) {
          integrity.events.set(event);
        }
      }
      delete paramsByStoreId[accountStoreId];

      if (paramsByStoreId[localStoreId]) {
        // The local store is streamed, the account events merged into it in
        // order, skip and limit applied to the merged sequence: with a limit,
        // the store reads at most skip + limit events (the most the merged
        // page can take from it).
        const localParams = paramsByStoreId[localStoreId];
        const skip = localParams.skip || 0;
        const limit = localParams.limit ?? null;
        localParams.skip = 0;
        if (limit != null) localParams.limit = skip + limit;
        delete paramsByStoreId[localStoreId];
        const sortDir = params.sortAscending ? 1 : -1;
        await mall.events.generateStreamsWithParamsByStore(context.user.id, { [localStoreId]: localParams },
          (storeSettings: unknown, stream: ReadableStream) => addEventsStreamFromStore(storeSettings, mergeSortedInto(stream, accountEvents, sortDir, skip, limit)));
      } else {
      // Only account store, no local store: skip/limit were removed from the
      // store query above, apply them here
        let selected = accountEvents;
        if (accountSkip) selected = selected.slice(accountSkip);
        if (accountLimit != null) selected = selected.slice(0, accountLimit);
        context.auditRecordCount = (typeof context.auditRecordCount === 'number' ? context.auditRecordCount : 0) + selected.length;
        result.addToConcatArrayStream('events', Readable.from(selected.map(forReader)));
      }
    }
  }

  // Several stores: each store is asked for its first skip + limit events
  // (sorted by time, from offset 0), the stores' sequences are merged in
  // order, and skip and limit are applied to the merged sequence. Ties: the
  // account and local stores first, then the other stores in the order the
  // query first names them.
  async function readStoresMerged () {
    const skip = params.skip ?? 0;
    const limit = params.limit ?? null;
    const storeLimit = limit == null ? null : skip + limit;
    const sortDir: 1 | -1 = params.sortAscending ? 1 : -1;
    for (const storeParams of Object.values(paramsByStoreId)) {
      storeParams.skip = 0;
      // null (no limit): the whole time range, streamed
      storeParams.limit = storeLimit;
    }
    const sources: ReadableStream[] = [];
    try {
      let accountEvents: Array<{ time: number }> | null = null;
      const accountParams = paramsByStoreId[accountStoreId];
      if (accountParams != null) {
        // Few events (one per account field): read whole, never streamed.
        delete accountParams.skip;
        delete accountParams.limit;
        accountParams.includeDerived = true;
        const events = await mall.events.getWithParamsByStore(context.user.id, { [accountStoreId]: accountParams });
        if (integrity.events.isActive) {
          for (const event of events) integrity.events.set(event);
        }
        accountEvents = events;
        delete paramsByStoreId[accountStoreId];
      }
      const localParams = paramsByStoreId[localStoreId];
      if (localParams != null) {
        delete paramsByStoreId[localStoreId];
        const extra = accountEvents;
        await mall.events.generateStreamsWithParamsByStore(context.user.id, { [localStoreId]: localParams },
          (storeSettings: unknown, stream: ReadableStream) => {
            sources.push(decorate(storeSettings, extra == null ? stream : mergeSortedInto(stream, extra, sortDir, 0, storeLimit)));
          });
      } else if (accountEvents != null) {
        // The account store already returns them sorted; sorted again here
        // in the requested direction as a cheap guard (a few events).
        const sorted = accountEvents.slice().sort((a, b) => sortDir * (a.time - b.time));
        sources.push(Readable.from(sorted.map(forReader)));
      }
      for (const storeId of Object.keys(paramsByStoreId)) {
        const onDone = storeId === AUDIT_STORE_ID ? releaseAuditSlot : null;
        await mall.events.generateStreamsWithParamsByStore(context.user.id, { [storeId]: paramsByStoreId[storeId] },
          (storeSettings: unknown, stream: ReadableStream) => {
            const source = decorate(storeSettings, stream);
            // The audit read slot is given back when the audit source is
            // done: read to its end, failed, or destroyed (the merge stops
            // early or the response goes away).
            if (onDone != null) finished(source, () => onDone());
            sources.push(source);
          });
      }
    } catch (err) {
      for (const source of sources) source.destroy();
      throw err;
    }
    publish(mergeSortedStreams(sources, sortDir, skip, limit));
  }
}

type TimedEvent = { time: number };

/**
 * One stream of the events of `sources`, each already sorted by time in
 * `sortDir` (1 ascending, -1 descending), merged in that order: the first
 * `skip` events of the merged sequence left out and, with a `limit`, at most
 * `limit` events passed on. Ties: the source of lowest index first; the order
 * inside a source is kept.
 *
 * Pull based: a source is read only when its previous event was passed on, so
 * backpressure reaches every source. Once the limit is reached, and when the
 * merged stream is destroyed (an aborted response), every unfinished source is
 * destroyed at once, which releases what it holds (a pooled database client,
 * a read slot). A source that fails fails the merged stream with its error.
 */
function mergeSortedStreams (sources: ReadableStream[], sortDir: 1 | -1, skip: number, limit: number | null): ReadableStream {
  const heads: Array<TimedEvent | null> = sources.map(() => null);
  const ended: boolean[] = sources.map((source) => source.readableEnded);
  let toSkip = skip;
  let toPass = limit ?? Infinity;
  let done = false; // ended, or destroyed: the sources are no longer read
  let demand = false;
  let running = false;
  let again = false;

  const merged: ReadableStream = new Readable({
    objectMode: true,
    read () {
      demand = true;
      progress();
    },
    destroy (err: Error | null, cb: (err?: Error | null) => void) {
      stopSources();
      cb(err);
    }
  });

  sources.forEach((source, i) => {
    if (source.destroyed && !source.readableEnded) {
      // Failed or closed before the merge was built: its 'error' / 'close'
      // will not come again. Next tick, so the caller can attach its own
      // listeners first; destroying the merged stream stops the other sources.
      const err = source.errored ?? errors.unexpectedError(new Error('An events source closed before its end'));
      process.nextTick(() => { if (!done) merged.destroy(err); });
      return;
    }
    source.on('readable', progress);
    source.on('end', () => {
      ended[i] = true;
      progress();
    });
    source.on('error', (err: Error) => {
      if (!done) merged.destroy(err);
    });
    source.on('close', () => {
      if (!ended[i] && !done) merged.destroy(errors.unexpectedError(new Error('An events source closed before its end')));
    });
  });

  function stopSources () {
    done = true;
    for (let i = 0; i < sources.length; i++) {
      if (!ended[i]) sources[i].destroy();
    }
  }

  // Re-entrant calls (a source's 'readable' raised while reading) are folded
  // into the running one.
  function progress () {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        step();
      } while (again);
    } finally {
      running = false;
    }
  }

  function step () {
    for (;;) {
      if (done) return;
      // Limit first: the sources are released as soon as it is reached, even
      // when the consumer is not reading (pushing the end needs no demand).
      if (toPass <= 0) return finish();
      if (!demand) return;
      let waiting = false;
      for (let i = 0; i < sources.length; i++) {
        if (ended[i] || heads[i] != null) continue;
        const event = sources[i].read() as TimedEvent | null;
        if (event === null) {
          waiting = true;
          continue;
        }
        if (typeof event.time !== 'number' || Number.isNaN(event.time)) {
          merged.destroy(errors.unexpectedError(new Error('An event without a numeric time cannot be sorted')));
          return;
        }
        heads[i] = event;
      }
      if (waiting) return; // 'readable' or 'end' of that source calls back
      let best = -1;
      for (let i = 0; i < heads.length; i++) {
        const head = heads[i];
        if (head == null) continue;
        if (best === -1 || sortDir * (head.time - heads[best]!.time) < 0) best = i;
      }
      if (best === -1) return finish(); // every source ended
      const event = heads[best];
      heads[best] = null;
      if (toSkip > 0) {
        toSkip--;
        continue;
      }
      toPass--;
      demand = merged.push(event);
    }
  }

  function finish () {
    stopSources();
    merged.push(null);
  }

  return merged;
}
/**
 * The events of `stream` (sorted by time in `sortDir`, 1 ascending) with
 * `extra` merged in order (an extra event before a streamed one of the same
 * time), the first `skip` events of the merged sequence left out and, with a
 * `limit`, at most `limit` events passed on.
 */
function mergeSortedInto (stream: ReadableStream, extra: Array<{ time: number }>, sortDir: 1 | -1, skip: number, limit: number | null): ReadableStream {
  const pending = extra.slice().sort((a, b) => sortDir * (a.time - b.time));
  let nextExtra = 0;
  let toSkip = skip;
  let toPass = limit ?? Infinity;
  const merger = new Transform({
    objectMode: true,
    transform (event: { time: number }, _enc: unknown, cb: (e?: Error | null) => void) {
      while (nextExtra < pending.length && sortDir * (pending[nextExtra].time - event.time) <= 0) emit(pending[nextExtra++]);
      emit(event);
      cb();
    },
    flush (cb: (e?: Error | null) => void) {
      while (nextExtra < pending.length) emit(pending[nextExtra++]);
      cb();
    }
  });
  function emit (event: unknown) {
    if (toSkip > 0) { toSkip--; return; }
    if (toPass <= 0) return;
    toPass--;
    merger.push(event);
  }
  return utils.pipeThrough(stream, merger);
}

async function init () {
  mall = await getMall();
  const config = await ready();
  configGet = (key: string) => config.get(key);
}

// A stream query as the middleware chain carries it (`storeId` set by
// validateStreamsQueriesAndSetStore, removed again by findEventsFromStore).
type StreamQueryItem = {
  storeId?: string;
  any?: string[];
  and?: unknown[];
  all?: unknown[];
  not?: unknown[];
  [k: string]: unknown;
};
// Wire forms of the `streams` parameter before normalization: a single
// stream id, an array of ids, a (possibly JSON-stringified) stream query
// object, or an array of queries. Normalized in place by the middleware.
type StreamsParamRaw = string | Record<string, unknown> | Array<string | Record<string, unknown>>;
type GetEventsParams = {
  streams?: StreamsParamRaw;
  arrayOfStreamQueries: Array<Record<string, unknown>>;
  arrayOfStreamQueriesWithStoreId: StreamQueryItem[];
  types?: Array<string> | null;
  fromTime?: number | null;
  toTime?: number | null;
  sortAscending?: boolean;
  skip?: number | null;
  limit?: number | null;
  state?: 'default' | 'all' | 'trashed' | null;
  modifiedSince?: number | null;
  includeDeletions?: boolean;
  [k: string]: unknown;
};
