/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';

import type { MallStreams, StreamsGetParams, StoredStream, StoreSupports } from './types.ts';
const require = createRequire(import.meta.url);

// Typed handle so `throwAPIError: never` flows into return-type inference.
const storeDataUtils: typeof import('./helpers/storeDataUtils.ts') = require('./helpers/storeDataUtils.ts');
const streamsUtils = require('./helpers/streamsUtils.ts');
const { treeUtils } = require('utils');
const { createId: cuid } = require('@paralleldrive/cuid2');
const errorFactory = require('errors').factory;
const { defaults: dataStoreDefaults } = require('@pryv/datastore');

/** Mall-level stream: the stored shape, plus pass-through of store-specific
 *  extra fields. */
type StreamLike = StoredStream & { [k: string]: unknown };
type StreamsStore = {
  getOne (userId: string, streamId: string, opts: Record<string, unknown>): Promise<StreamLike | null>;
  get (userId: string, opts: Record<string, unknown>): Promise<StreamLike[]>;
  getDeletions (userId: string, opts: { deletedSince: number }): Promise<StreamLike[]>;
  create (userId: string, streamData: StreamLike): Promise<StreamLike>;
  createDeleted (userId: string, streamData: StreamLike): Promise<StreamLike>;
  update (userId: string, streamData: StreamLike): Promise<StreamLike>;
  delete (userId: string, streamId: string): Promise<unknown>;
  deleteAll (userId: string): Promise<unknown>;
  hasFeatureGetParamsExcludedIds?: boolean;
};
type StoresHolder = {
  storesById: Map<string, { streams: StreamsStore, supports?: () => StoreSupports }>;
  storeDescriptionsByStore: Map<{ streams: StreamsStore }, { name: string }>;
};
type GetParams = StreamsGetParams;

/**
 * Complete the tracking properties the stream schema requires on streams read
 * from a store, through the whole tree. Streams written server-side before the
 * create path stamped them were stored without; they read with the datastore
 * "unknown" defaults. Only absent or null values are filled; deletion records
 * (`{ id, deleted }`) are left as they are.
 * **Note**: mutates the given streams, so stores must return copies, never
 * their cached objects (the local stores and the account store do).
 */
function fillMissingTrackingProperties (streams: Array<StreamLike | null | undefined>): void {
  for (const stream of streams) {
    if (stream == null || stream.deleted != null) continue;
    stream.created ??= dataStoreDefaults.UnknownDate;
    stream.modified ??= dataStoreDefaults.UnknownDate;
    stream.createdBy ??= dataStoreDefaults.UnknownAccessId;
    stream.modifiedBy ??= dataStoreDefaults.UnknownAccessId;
    if (Array.isArray(stream.children)) fillMissingTrackingProperties(stream.children as StreamLike[]);
  }
}

/**
 * Storage for streams.
 * Dispatches requests to each data store's streams.
 */
class MallUserStreams implements MallStreams {
  /**
   * @default new Map()
   */
  streamsStores: Map<string, StreamsStore> = new Map();
  /**
   * Store names are used for the stores' root pseudo-streams.
   * @default new Map()
   */
  storeNames: Map<string, string> = new Map();

  /** Per-store `DataStore.supports` declarations (announced on root pseudo-streams). */
  storeSupports: Map<string, StoreSupports> = new Map();

  constructor (storesHolder: StoresHolder) {
    for (const [storeId, store] of storesHolder.storesById) {
      this.streamsStores.set(storeId, store.streams);
      this.storeNames.set(storeId, storesHolder.storeDescriptionsByStore.get(store)!.name);
      this.storeSupports.set(storeId, typeof store.supports === 'function' ? store.supports() : {});
    }
  }

  /**
   * Extra properties for a store's root pseudo-stream: announce the store's
   * capability declaration to clients via clientData (when non-empty).
   */
  _rootStreamExtras (storeId: string): Record<string, unknown> {
    const supports = this.storeSupports.get(storeId);
    if (supports == null || Object.keys(supports).length === 0) return {};
    return { clientData: { 'pryv-datastore:supports': supports } };
  }

  /**
   * Get a single stream from id and optional storeId.
   * Will not expand children. Trashed streams included.
   * @param [storeId] - when given, `streamId` is the in-store id; else the
   *   store is parsed from `streamId`
   */
  async getOneWithNoChildren (userId: string, streamId: string, storeId?: string | null): Promise<StreamLike | null> {
    if (storeId == null) {
      [storeId, streamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamId);
    }
    const sid = storeId!;
    const streamsStore = this.streamsStores.get(sid);
    if (!streamsStore) { return null; }

    if (streamId === '*' && sid !== 'local') {
      return streamsUtils.createStoreRootStream({
        id: sid,
        name: this.storeNames.get(sid)
      }, {
        children: [],
        childrenHidden: true, // To be discussed
        ...this._rootStreamExtras(sid)
      });
    }

    const stream = await streamsStore.getOne(userId, streamId, {
      includeTrashed: true,
      childrenDepth: 0
    });
    fillMissingTrackingProperties([stream]);
    return stream;
  }

  /**
   * The stream `params.id` with its children (`params.childrenDepth`), or all
   * root streams of the store when no id (or `*`) is given. A root query on
   * the local store also lists the account streams and, unless
   * `params.hideStoreRoots`, the childless root pseudo-streams of the other
   * stores (managed store excepted). Other stores' streams come back with
   * their store prefix, under their store root on a root query.
   * @see https://pryv.github.io/reference/#get-streams
   */
  async get (userId: string, params: GetParams): Promise<StreamLike[]> {
    // -------- cleanup params --------- //
    let streamId = params.id || '*';
    let storeIdRaw = params.storeId;
    if (storeIdRaw == null) {
      [storeIdRaw, streamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamId);
    }
    const storeId = storeIdRaw!;
    params.childrenDepth = params.childrenDepth || 0;
    const excludedIds = params.excludedIds || [];
    const hideStoreRoots = params.hideStoreRoots || false;
    // ------- create result ------//
    let res: StreamLike[] = [];
    // *** root query we just expose store handles & local streams
    // might be moved in localDataStore ?
    if (streamId === '*' &&
            storeId === storeDataUtils.LocalStoreId &&
            !hideStoreRoots) {
      res = getChildlessRootStreamsForOtherStores(this);
    }
    // ------ Query Store -------------//
    const streamsStore = this.streamsStores.get(storeId)!;
    if (streamsStore == null) {
      throw errorFactory.unknownResource('Store', storeId);
    }
    const storeQuery = {
      includeTrashed: params.includeTrashed,
      childrenDepth: params.childrenDepth,
      excludedIds: streamsStore.hasFeatureGetParamsExcludedIds
        ? excludedIds
        : []
    };

    if (streamId !== '*') {
      const stream = await streamsStore.getOne(userId, streamId, storeQuery);
      if (stream != null) res.push(stream);
    } else { // root query
      const streams = await streamsStore.get(userId, storeQuery);
      res.push(...streams);

      // For root queries on local store, also include account store streams
      // (account is passthrough: its stream IDs are already correct)
      if (storeId === storeDataUtils.LocalStoreId) {
        const accountStore = this.streamsStores.get(storeDataUtils.AccountStoreId);
        if (accountStore) {
          const accountStreams = await accountStore.get(userId, storeQuery);
          res.push(...accountStreams);
        }
      }
    }

    // if store does not support excludeIds, perform it here
    if (!streamsStore.hasFeatureGetParamsExcludedIds &&
            excludedIds.length > 0) {
      res = performExclusion(res, excludedIds);
    }
    if (storeId === storeDataUtils.LocalStoreId) {
      // Local streams written server-side before the create path stamped the
      // tracking properties are stored without them.
      fillMissingTrackingProperties(res);
    } else {
      // A store may leave out the tracking properties the stream schema
      // requires (the audit store did): fill the datastore defaults.
      dataStoreDefaults.applyOnStreams(res);
      // `applyOnStreams` fills undefined values only; a store may also answer null.
      fillMissingTrackingProperties(res);
      // add Prefix
      streamsUtils.addStoreIdPrefixToStreams(storeId, res);
      if (streamId === '*') {
        // add root stream
        res = [
          streamsUtils.createStoreRootStream({
            id: storeId,
            name: this.storeNames.get(storeId)
          }, {
            children: res,
            ...this._rootStreamExtras(storeId)
          })
        ];
      }
    }
    return res;
    function getChildlessRootStreamsForOtherStores (self: MallUserStreams): StreamLike[] {
      const res: StreamLike[] = [];
      for (const [storeId, storeName] of self.storeNames) {
        // Passthrough stores (local, account) don't get pseudo-root streams;
        // the managed store is never listed implicitly (asked for by its root).
        if (!storeDataUtils.isPassthroughStore(storeId) && storeId !== storeDataUtils.ManagedStoreId) {
          res.push(streamsUtils.createStoreRootStream({
            id: storeId,
            name: storeName
          }, {
            children: [],
            childrenHidden: true, // To be discussed
            ...self._rootStreamExtras(storeId)
          }));
        }
      }
      return res;
    }
    function performExclusion (res: StreamLike[], excludedIds: string[]): StreamLike[] {
      return treeUtils.filterTree(res, false, (stream: StreamLike) => !excludedIds.includes(stream.id));
    }
  }

  /**
   * Deletion records of streams.
   * @param [deletedSince] - default: all of them
   * @param [storeIds] - default: the local store only
   */
  async getDeletions (userId: string, deletedSince?: number | null, storeIds?: string[]): Promise<StreamLike[]> {
    if (deletedSince == null) { deletedSince = Number.MIN_SAFE_INTEGER; }
    storeIds = storeIds || [storeDataUtils.LocalStoreId];
    const result: StreamLike[] = [];
    for (const storeId of storeIds) {
      const streamsStore = this.streamsStores.get(storeId)!;
      const deletedStreams = await streamsStore.getDeletions(userId, { deletedSince });
      result.push(...deletedStreams);
    }
    return result;
  }

  /**
   * As some stores might not keep "deletion" records
   * A "local" cache of deleted streams could be implemented
   * This is mostly used by tests fixtures for now
   */
  async createDeleted (userId: string, streamData: StreamLike): Promise<StreamLike> {
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(streamData.id);
    if (streamData.deleted == null) { throw errorFactory.invalidRequestStructure('Missing deleted timestamp for deleted stream', streamData); }
    const streamsStore = this.streamsStores.get(storeId)!;
    const res = await streamsStore.createDeleted(userId, streamData);
    return res;
  }

  async create (userId: string, streamData: StreamLike): Promise<StreamLike> {
    if (streamData.deleted != null) {
      return await this.createDeleted(userId, streamData);
    }
    const streamForStore = structuredClone(streamData);
    // 0- Prepare default values
    if (streamForStore.trashed !== true) {
      delete streamForStore.trashed;
    }
    if (streamForStore.deleted === undefined) {
      streamForStore.deleted = null;
    }
    // Tracking properties: a stream the server creates itself (outside the
    // streams API, which always sets all four) is stamped here, with
    // `SystemAccessId` as the author. Only missing values are filled.
    streamForStore.created ??= Date.now() / 1000;
    streamForStore.modified ??= streamForStore.created;
    streamForStore.createdBy ??= dataStoreDefaults.SystemAccessId;
    streamForStore.modifiedBy ??= streamForStore.createdBy;
    // 1- Check if there is a parent stream
    let parentStoreId = storeDataUtils.LocalStoreId;
    let parentStoreStreamId;
    if (streamForStore.parentId != null) {
      [parentStoreId, parentStoreStreamId] =
                storeDataUtils.parseStoreIdAndStoreItemId(streamForStore.parentId);
      streamForStore.parentId = parentStoreStreamId;
    }
    // 2- Check streamId and store
    let storeId, storeStreamId;
    if (streamForStore.id == null) {
      storeId = parentStoreId;
      streamForStore.id = cuid();
    } else {
      [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamData.id);
      if (parentStoreId !== storeId) {
        throw errorFactory.invalidRequestStructure('streams cannot have an id different non matching from their parentId store', streamData);
      }
      streamForStore.id = storeStreamId;
    }
    const streamsStore = this.streamsStores.get(storeId)!;
    // 3 - The parent must exist (a store root, `:store:`, always does). A
    // stream written under an absent parent is never returned by any read:
    // server-side creators get the refusal the streams API gives.
    const parentAndSiblings = await this.get(userId, {
      id: streamData.parentId ?? undefined,
      childrenDepth: 1,
      includeTrashed: true
    });
    if (streamData.parentId != null && parentStoreStreamId !== '*' && parentAndSiblings.length === 0) {
      throw errorFactory.unknownReferencedResource('stream', 'parentId', streamData.parentId);
    }
    // 4 - Check if this Id has already been taken
    const existingStream = await streamsStore.getOne(userId, streamForStore.id, { includeTrashed: true });
    if (existingStream != null) {
      throw errorFactory.itemAlreadyExists('stream', { id: streamData.id });
    }

    // 5- Check if a sibling stream with the same name exists
    const siblingNames = namesOfChildren(parentAndSiblings, streamData.parentId, []);
    if (siblingNames.includes(streamForStore.name)) {
      throw errorFactory.itemAlreadyExists('stream', { name: streamData.name });
    }
    // 6 - Insert stream. The pre-checks above are a fast path only: two
    // concurrent creates can both pass them and then race on the insert, where
    // the store's unique constraint is the real serialization point. Map that
    // duplicate to the same item-already-exists the pre-checks return, rather
    // than letting the raw engine error surface as an unexpected-error.
    let res: StreamLike;
    try {
      res = await streamsStore.create(userId, streamForStore);
    } catch (err) {
      const dup = err as { isDuplicate?: boolean, isDuplicateIndex?: (key: string) => boolean };
      if (dup.isDuplicate === true) {
        // A sibling-name collision reports the conflicting name; a primary-key
        // (or id-shaped path) collision reports the conflicting id. This mirrors
        // the two pre-check errors above.
        if (typeof dup.isDuplicateIndex === 'function' && dup.isDuplicateIndex('sibling')) {
          throw errorFactory.itemAlreadyExists('stream', { name: streamData.name }, err as Error);
        }
        throw errorFactory.itemAlreadyExists('stream', { id: streamData.id ?? storeDataUtils.getFullItemId(storeId, streamForStore.id) }, err as Error);
      }
      throw err;
    }

    fillMissingTrackingProperties([res]);
    if (storeId !== storeDataUtils.LocalStoreId) {
      // add Prefix
      streamsUtils.addStoreIdPrefixToStreams(storeId, [res]);
    }
    return res;
  }

  async update (userId: string, streamData: StreamLike): Promise<StreamLike> {
    const streamForStore = structuredClone(streamData);
    const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamData.id);
    streamForStore.id = storeStreamId;
    // Tracking properties: a server-side update that does not stamp the
    // change (the streams API always does) is recorded as a system write.
    streamForStore.modified ??= Date.now() / 1000;
    streamForStore.modifiedBy ??= dataStoreDefaults.SystemAccessId;

    // 1- Check if there is a parent stream update
    if (streamForStore.parentId != null) {
      const [parentStoreId, parentStoreStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamForStore.parentId);
      if (parentStoreId !== storeId) {
        throw errorFactory.invalidRequestStructure('streams cannot have an id different non matching from their parentId store', streamData);
      }
      streamForStore.parentId = parentStoreStreamId;
    }

    // 2- Check if a sibling stream with the same name exists
    const siblingNames = await this.getNamesOfChildren(userId, streamData.parentId, [streamData.id]);
    if (siblingNames.includes(streamForStore.name)) {
      throw errorFactory.itemAlreadyExists('stream', { name: streamData.name });
    }
    // 3 - Update stream
    const streamsStore = this.streamsStores.get(storeId)!;
    const res = await streamsStore.update(userId, streamForStore);
    fillMissingTrackingProperties([res]);
    if (storeId !== storeDataUtils.LocalStoreId) {
      // add Prefix
      streamsUtils.addStoreIdPrefixToStreams(storeId, [res]);
    }
    return res;
  }

  // ---------------------- delete ----------------- //
  async delete (userId: string, streamId: string): Promise<unknown> {
    const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamId);
    const streamsStore = this.streamsStores.get(storeId)!;
    return await streamsStore.delete(userId, storeStreamId);
  }

  /**
   * Used by tests
   * Might be replaced by standard delete.
   */
  async deleteAll (userId: string, storeId: string): Promise<void> {
    const streamsStore = this.streamsStores.get(storeId)!;
    await streamsStore.deleteAll(userId);
  }

  // -------------------- utils ------------------- //
  /**
   * @private
   * Names of the children of `streamId` (the root streams of a root query when null),
   * trashed ones included, minus `exludedIds`.
   */
  async getNamesOfChildren (userId: string, streamId: string | null | undefined, exludedIds: string[]): Promise<Array<string | undefined>> {
    const streams = await this.get(userId, {
      id: streamId ?? undefined,
      childrenDepth: 1,
      includeTrashed: true
    });
    return namesOfChildren(streams, streamId, exludedIds);
  }
}

/**
 * Names of the children of `streamId` (the roots when null), from the answer
 * of `get({ id: streamId, childrenDepth: 1 })`.
 */
function namesOfChildren (streams: StreamLike[], streamId: string | null | undefined, exludedIds: string[]): Array<string | undefined> {
  let streamsToCheck: StreamLike[] = [];
  if (streamId == null) {
    // root
    streamsToCheck = streams;
  } else if (streams.length > 0) {
    streamsToCheck = streams[0].children || [];
  }
  return streamsToCheck
    .filter((s: StreamLike) => !exludedIds.includes(s.id))
    .map((s: StreamLike) => s.name);
}
export default MallUserStreams;
export { MallUserStreams };
