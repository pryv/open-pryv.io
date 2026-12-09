/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Readable as ReadableType } from 'node:stream';
import type { NormalizedCondition, StoreSupports } from '../../../storages/shared/contentQueryConditions.ts';

import type { MallEvents, EventQuery, EventOptions, StoreSettings, ParamsByStore, AttachmentItem, UpdateManySpec, MallTransactionLike, StoredEvent } from './types.ts';
const require = createRequire(import.meta.url);

const { deepMerge, pipeThrough } = require('utils');
const assert = require('assert');
// Typed handle so `throwAPIError: never` flows into return-type inference.
const storeDataUtils: typeof import('./helpers/storeDataUtils.ts') = require('./helpers/storeDataUtils.ts');
const eventsUtils = require('./helpers/eventsUtils.ts');
const eventsQueryUtils = require('./helpers/eventsQueryUtils.ts');

const errorFactory = require('errors').factory;
const { ErrorIds } = require('errors');
const { getConditionsSupportError } = require('../../../storages/shared/contentQueryConditions.ts');
const integrity = require('business/src/integrity/index.ts').default;
const datastoreSDK = require('@pryv/datastore');
const { SystemAccessId } = datastoreSDK.defaults;
// The SDK's base events object: a store method still equal to its method is
// one the store does not implement (the SDK default answers
// `unsupported-operation`).
const sdkUserEventsBase = Object.getPrototypeOf(datastoreSDK.createUserEvents({}));

const { Readable } = require('stream');

const { createId: cuid } = require('@paralleldrive/cuid2');

/** Mall-level event: the stored shape, plus pass-through of store-specific
 *  extra fields (deepMerge/fieldsToDelete pipelines index by field name). */
type EventLike = StoredEvent & { [k: string]: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EventsStore = any; // Each store's UserEvents implementation; varied per backend.
type StoresHolder = {
  storesById: Map<string, { events: EventsStore, supports?: () => StoreSupports }>;
  storeDescriptionsByStore: Map<unknown, { settings: StoreSettings }>;
};
type Transaction = MallTransactionLike | null | undefined;

/**
 * Storage for events.
 * Dispatches requests to each data store's events.
 */
class MallUserEvents implements MallEvents {
  eventsStores: Map<string, EventsStore> = new Map();
  storeSettings: Map<string, StoreSettings> = new Map();
  storeSupports: Map<string, StoreSupports> = new Map();

  constructor (storesHolder: StoresHolder) {
    for (const [storeId, store] of storesHolder.storesById) {
      this.eventsStores.set(storeId, store.events);
      this.storeSettings.set(storeId, storesHolder.storeDescriptionsByStore.get(store)!.settings);
      this.storeSupports.set(storeId, typeof store.supports === 'function' ? store.supports() : {});
    }
  }

  /**
   * Check content/clientData conditions in `params` against the store's
   * capability declaration (`DataStore.supports`). Returns an error detail
   * string, or null when the store can serve the query.
   */
  getContentQuerySupportError (storeId: string, params: unknown): string | null {
    if (params == null || typeof params !== 'object') return null;
    const p = params as { content?: NormalizedCondition[], clientData?: NormalizedCondition[] };
    if (p.content == null && p.clientData == null) return null;
    const conditions = [...(p.content ?? []), ...(p.clientData ?? [])];
    const detail = getConditionsSupportError(this.storeSupports.get(storeId), conditions);
    return detail == null ? null : `Store '${storeId}': ${detail}.`;
  }

  _assertContentQuerySupported (storeId: string, params: unknown): void {
    const detail = this.getContentQuerySupportError(storeId, params);
    if (detail != null) throw errorFactory.invalidOperation(detail);
  }

  // ----------------- GET ----------------- //

  /**
   * Get one event without filtering: trashed and deleted events included.
   * Null when no store holds it.
   */
  async getOne (userId: string, fullEventId: string): Promise<EventLike | null> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(fullEventId);
    const eventsStore = this.eventsStores.get(storeId);
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    try {
      const event = await eventsStore.getOne(userId, storeEventId);
      if (event != null) {
        const converted = eventsUtils.convertEventFromStore(storeId, event);
        if (storeId === storeDataUtils.AccountStoreId && integrity.events.isActive) {
          integrity.events.set(converted);
        }
        return converted;
      }
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
    // Account events have plain field-name IDs (e.g. 'language') that route
    // to the local store. Fall back to the account store when not found locally.
    if (storeId === storeDataUtils.LocalStoreId) {
      const accountStoreId = storeDataUtils.AccountStoreId;
      const accountStore = this.eventsStores.get(accountStoreId);
      if (accountStore) {
        try {
          const event = await accountStore.getOne(userId, fullEventId);
          if (event != null) {
            const converted = eventsUtils.convertEventFromStore(accountStoreId, event);
            if (integrity.events.isActive) integrity.events.set(converted);
            return converted;
          }
        } catch (e) {
          // Ignored: the account store does not have it either
        }
      }
    }
    return null;
  }

  async getHistory (userId: string, fullEventId: string): Promise<EventLike[]> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(fullEventId);
    const eventsStore = this.eventsStores.get(storeId);
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    const res: EventLike[] = [];
    try {
      const events = await eventsStore.getHistory(userId, storeEventId);
      for (const event of events) {
        const converted = eventsUtils.convertEventFromStore(storeId, event);
        if (storeId === storeDataUtils.AccountStoreId && integrity.events.isActive) {
          integrity.events.set(converted);
        }
        res.push(converted);
      }
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
    return res;
  }

  async get (userId: string, params: EventQuery): Promise<EventLike[]> {
    return await this.getWithParamsByStore(userId, eventsQueryUtils.getParamsByStore(params));
  }

  /**
   * Specific to Mall, allow query with a prepared query by store
   */
  async getWithParamsByStore (userId: string, paramsByStore: ParamsByStore): Promise<EventLike[]> {
    const res: EventLike[] = [];
    for (const storeId of Object.keys(paramsByStore)) {
      const eventsStore = this.eventsStores.get(storeId);
      const params = paramsByStore[storeId];
      this._assertContentQuerySupported(storeId, params);
      try {
        const query = eventsQueryUtils.getStoreQueryFromParams(params);
        const options = eventsQueryUtils.getStoreOptionsFromParams(params);
        const events = await readStoreEvents(eventsStore, userId, query, options);
        for (const event of events) {
          res.push(eventsUtils.convertEventFromStore(storeId, event));
        }
      } catch (e) {
        storeDataUtils.throwAPIError(e, storeId);
      }
    }
    return res;
  }

  /**
   * Specific to Mall, allow query with a prepared query by store.
   * One store only: for several, an Error is returned (not thrown).
   */
  async getStreamedWithParamsByStore (userId: string, paramsByStore: ParamsByStore): Promise<ReadableType | Error> {
    if (Object.keys(paramsByStore).length !== 1) {
      return new Error('getStreamed only supported for one store at a time');
    }
    const storeId = Object.keys(paramsByStore)[0];
    const eventsStore = this.eventsStores.get(storeId);
    const params = paramsByStore[storeId];
    this._assertContentQuerySupported(storeId, params);
    try {
      const query = eventsQueryUtils.getStoreQueryFromParams(params);
      const options = eventsQueryUtils.getStoreOptionsFromParams(params);

      const eventsStreamFromDB = await readStoreEventsStreamed(eventsStore, userId, query, options);
      // pipeThrough, not pipe: the store's stream may own a pooled DB client, and
      // an aborted response has to reach it through every wrap on the way out.
      return pipeThrough(eventsStreamFromDB, new eventsUtils.ConvertEventFromStoreStream(storeId));
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
  }

  /**
   * To create a streamed result from multiple stores: `events.get` passes a callback
   * that adds each store's stream to the result.
   */
  async generateStreamsWithParamsByStore (userId: string, paramsByStore: ParamsByStore, addEventsStreamCallback: (settings: StoreSettings | undefined, stream: ReadableType | Error) => void): Promise<void> {
    for (const storeId of Object.keys(paramsByStore)) {
      const settings = this.storeSettings.get(storeId);
      const params = paramsByStore[storeId];
      try {
        addEventsStreamCallback(settings, await this.getStreamedWithParamsByStore(userId, { [storeId]: params }));
      } catch (e) {
        storeDataUtils.throwAPIError(e, storeId);
      }
    }
  }

  /**
   * The deletion records of one store matching `query`, as a stream (left as
   * the store returns them, store ids not added).
   */
  async getDeletionsStreamed (storeId: string, userId: string, query: EventQuery, options?: EventOptions): Promise<AsyncIterable<EventLike>> {
    const eventsStore = this.eventsStores.get(storeId);
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    return eventsStore.getDeletionsStreamed(userId, query, options);
  }

  /**
   * Same as `getDeletionsStreamed`, collected in an array.
   */
  async getDeletions (storeId: string, userId: string, query: EventQuery, options?: EventOptions): Promise<EventLike[]> {
    const resultStream = await this.getDeletionsStreamed(storeId, userId, query, options);
    const res: EventLike[] = [];
    for await (const item of resultStream) {
      res.push(item);
    }
    return res;
  }

  // ----------------- CREATE ----------------- //

  /**
   * Create an event without attachments (see `createWithAttachments`).
   * @param [doNotOverrideIntegrity] - Used by tests to create event with preset integrity such as historical data
   */
  async create (userId: string, eventData: Partial<EventLike>, mallTransaction?: Transaction, doNotOverrideIntegrity = false): Promise<EventLike> {
    assert.ok(eventData.attachments == null || eventData.attachments.length === 0,
      'Attachments must be added after event creation');
    const { storeId, eventsStore, storeEvent, storeTransaction } = await this.prepareForStore(eventData, mallTransaction, doNotOverrideIntegrity);
    try {
      const res = await eventsStore.create(userId, storeEvent, storeTransaction);
      return eventsUtils.convertEventFromStore(storeId, res);
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
  }

  // ----------------- ATTACHMENTS ----------------- //

  /** Not part of a mall transaction: the file is stored, then the event updated. */
  async addAttachment (userId: string, eventId: string, attachmentItem: AttachmentItem): Promise<EventLike> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(eventId);
    refuseManagedAttachments(storeId);
    const eventsStore = this.eventsStores.get(storeId);
    const storeEvent = await eventsStore.addAttachment(userId, storeEventId, attachmentItem);
    const event = eventsUtils.convertEventFromStore(storeId, storeEvent);
    return event;
  }

  async getAttachment (userId: string, eventData: EventLike, fileId: string): Promise<unknown> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(eventData.id);
    const eventsStore = this.eventsStores.get(storeId);
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    return await eventsStore.getAttachment(userId, storeEventId, fileId);
  }

  async deleteAttachment (userId: string, eventId: string, fileId: string, mallTransaction?: Transaction): Promise<EventLike> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(eventId);
    const eventsStore = this.eventsStores.get(storeId);
    const storeTransaction = mallTransaction ? await mallTransaction.getStoreTransaction(storeId) : null;
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    const eventFromStore = await eventsStore.deleteAttachment(userId, storeEventId, fileId, storeTransaction);
    const event = eventsUtils.convertEventFromStore(storeId, eventFromStore);
    return event;
  }

  /** Not part of a mall transaction: the event is created, then each file added. */
  async createWithAttachments (userId: string, eventDataWithoutAttachments: Partial<EventLike>, attachmentsItems: AttachmentItem[]): Promise<EventLike> {
    // Refused before the event is written, not after (no event left without its files).
    if (attachmentsItems.length > 0) {
      const ref = eventDataWithoutAttachments.id ?? eventDataWithoutAttachments.streamIds?.[0];
      if (ref != null) refuseManagedAttachments(storeDataUtils.parseStoreIdAndStoreItemId(ref)[0]);
    }
    let event = await this.create(userId, eventDataWithoutAttachments);
    for (const attachmentItem of attachmentsItems) {
      event = await this.addAttachment(userId, event.id, attachmentItem);
    }
    return event;
  }

  // ----------------- UPDATE ----------------- //

  /**
   * @param opts.onlyIfNotTrashed compare-and-set: apply the update only while
   *   the event is still untrashed. Exactly one of N concurrent callers wins;
   *   the losers get `null` back instead of the usual "could not update" error,
   *   because losing the race is an expected outcome, not a failure.
   */
  async update (userId: string, newEventData: Partial<EventLike>, mallTransaction?: Transaction, opts?: { onlyIfNotTrashed?: boolean; skipVersioning?: boolean }): Promise<EventLike | null> {
    // update integrity field and recalculate if needed
    // integrity calculation is done on event.id and streamIds that includes the store prefix;
    // integrity off: the stored hash (computed while it was on) goes, it no longer matches
    eventsUtils.normaliseDurationToStored(newEventData);
    integrity.events.set(newEventData);
    // Invariant: update is only called with an existing event's id set.
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(newEventData.id!);
    const storeEvent = toStoreEvent(storeId, newEventData);
    const eventsStore = this.eventsStores.get(storeId);
    const storeTransaction = mallTransaction
      ? await mallTransaction.getStoreTransaction(storeId)
      : null;
    try {
      const success = await eventsStore.update(userId, storeEvent, storeTransaction, opts);
      if (!success) {
        if (opts?.onlyIfNotTrashed) return null; // lost the race: expected
        throw errorFactory.invalidItemId('Could not update event with id ' + newEventData.id);
      }
      return eventsUtils.convertEventFromStore(storeId, storeEvent);
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
  }

  /**
   * Read-merge-write of one event: `merge` receives the event as stored at
   * write time and returns the full event to write (integrity is recomputed
   * on it), or null to write nothing. Nothing written to the event between a
   * caller's earlier read and this write is lost, as long as `merge` keeps
   * what it does not mean to change. `merge` must be synchronous.
   *
   * Stores that implement `updateWithMerge` run it atomically (local
   * PostgreSQL and SQLite stores); for the others it is a best-effort
   * read then update.
   * @returns the written event, or null when `merge` returned null
   * @throws invalid-item-id when the event is not found
   */
  async updateWithMerge (userId: string, fullEventId: string, merge: (stored: EventLike) => EventLike | null, mallTransaction?: Transaction, opts?: { skipVersioning?: boolean }): Promise<EventLike | null> {
    const [storeId, storeEventId] = storeDataUtils.parseStoreIdAndStoreItemId(fullEventId);
    const eventsStore = this.eventsStores.get(storeId);
    if (!eventsStore) {
      throw errorFactory.unknownResource(`Unknown store "${storeId}"`, storeId);
    }
    if (typeof eventsStore.updateWithMerge !== 'function') {
      const stored = await this.getOne(userId, fullEventId);
      if (stored == null) throw errorFactory.invalidItemId('Could not update event with id ' + fullEventId);
      const next = merge(stored);
      if (next == null) return null;
      return await this.update(userId, next, mallTransaction, opts);
    }
    // An error of the merge itself (e.g. a request moving the event to another
    // store's stream) is the caller's to see as thrown, not a store failure:
    // it is kept aside, the store writes nothing, and it is rethrown below.
    let mergeError: unknown = null;
    const storeMerge = (storeStored: EventLike): EventLike | null => {
      try {
        const next = merge(eventsUtils.convertEventFromStore(storeId, storeStored));
        if (next == null) return null;
        next.id = fullEventId;
        eventsUtils.normaliseDurationToStored(next);
        integrity.events.set(next); // off: removes the stored hash, as `update`
        return toStoreEvent(storeId, next);
      } catch (err) {
        mergeError = err;
        return null;
      }
    };
    const storeTransaction = mallTransaction
      ? await mallTransaction.getStoreTransaction(storeId)
      : null;
    let res;
    try {
      res = await eventsStore.updateWithMerge(userId, storeEventId, storeMerge, storeTransaction, opts);
    } catch (e) {
      storeDataUtils.throwAPIError(e, storeId);
    }
    if (mergeError != null) throw mergeError;
    if (res === false) throw errorFactory.invalidItemId('Could not update event with id ' + fullEventId);
    if (res == null) return null;
    return eventsUtils.convertEventFromStore(storeId, res);
  }

  /**
   * Update every event matching `query` (one store only), see `updateStreamedMany`.
   * @param userId - userId
   * @param query - query to find events @see events.get params
   * @param update - perform update as per the following
   * @param update.fieldsToSet - fields deep-merged into each matching event
   * @param update.fieldsToDelete - remove fields from matching events (`attachments` also deletes the files)
   * @param update.addStreams - array of streams ids to add to the events streamIds
   * @param update.removeStreams - array of streams ids to be removed from the events streamIds
   * @param update.filter - function to filter events to update (return true to update), given the modified event
   * @param [forEachEvent] - each updated event is passed as parameter, null is passed after last event;
   *   the result is then null instead of the array of updated events.
   */
  async updateMany (userId: string, query: EventQuery, update: UpdateManySpec, forEachEvent: ((e: EventLike | null) => unknown) | null, mallTransaction?: Transaction): Promise<EventLike[] | null> {
    const result: EventLike[] = [];
    const streamedUpdate = await this.updateStreamedMany(userId, query, update, mallTransaction);
    for await (const event of streamedUpdate) {
      if (forEachEvent != null) {
        forEachEvent(event);
      } else {
        result.push(event);
      }
    }
    if (forEachEvent != null) {
      forEachEvent(null);
      return null;
    }
    return result;
  }

  /**
   * Update every event matching `query`, as a stream of the updated events.
   * The query must target one store: a multi-store query throws.
   * @param userId - userId
   * @param query - query to find events @see events.get params
   * @param update - perform update as per the following (see `updateMany`)
   */
  async updateStreamedMany (userId: string, query: EventQuery, update: UpdateManySpec = {}, mallTransaction?: Transaction): Promise<ReadableType> {
    const paramsByStore = eventsQueryUtils.getParamsByStore(query);
    // fetch events to be updated
    const streamedMatchingEvents = await this.getStreamedWithParamsByStore(userId, paramsByStore);
    // getStreamed returns an Error for multi-store queries: thrown here, rather
    // than failing with a TypeError when iterating.
    if (streamedMatchingEvents instanceof Error) throw streamedMatchingEvents;
    // post-guard capture: keeps the narrowing inside the generator closure
    const matchingEvents: ReadableType = streamedMatchingEvents;
    const mallEvents = this;
    async function * reader () {
      for await (const eventData of matchingEvents) {
        const newEventData = deepMerge(eventData, update.fieldsToSet);
        if (update.addStreams && update.addStreams.length > 0) {
          newEventData.streamIds = [...new Set([...(newEventData.streamIds ?? []), ...update.addStreams])];
        }
        if (update.removeStreams && update.removeStreams.length > 0) {
          const toRemove = update.removeStreams;
          newEventData.streamIds = (newEventData.streamIds ?? []).filter((id: string) => !toRemove.includes(id));
        }
        // eventually remove fields from event
        if (update.fieldsToDelete && update.fieldsToDelete.length > 0) {
          // remove attachments if needed
          if (update.fieldsToDelete.includes('attachments') &&
                        eventData.attachments != null) {
            for (const attachment of eventData.attachments) {
              await mallEvents.deleteAttachment(userId, eventData.id, attachment.id, mallTransaction);
            }
          }
          for (const field of update.fieldsToDelete) {
            delete newEventData[field];
          }
        }
        if (update.filter == null || update.filter(newEventData)) {
          const updatedEvent = await mallEvents.update(userId, newEventData, mallTransaction);
          yield updatedEvent;
        }
      }
      // finish the iterator
      return true;
    }
    return Readable.from(reader());
  }

  // ----------------- DELETE / UPDATE ----------------- //

  async delete (userId: string, originalEvent: EventLike, mallTransaction?: Transaction): Promise<void> {
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(originalEvent.id);
    const originalStoreEvent = eventsUtils.convertEventToStore(storeId, originalEvent);
    const eventsStore = this.eventsStores.get(storeId);
    const storeTransaction = mallTransaction ? await mallTransaction.getStoreTransaction(storeId) : null;
    await eventsStore.delete(userId, originalStoreEvent, storeTransaction);
  }

  // ----------------- UTILS -----------------

  /**
   * Prepares an event for `create` (which `createWithAttachments` goes through):
   * assigns the id, fills the missing tracking properties (`created` /
   * `modified` = now, `createdBy` / `modifiedBy` = `SystemAccessId`) and
   * computes the integrity.
   * @param [doNotOverrideIntegrity] - Used during tests to store raw events (ex: history or deleted event);
   *   the tracking properties are then left as given too
   * @private
   */
  async prepareForStore (eventData: Partial<EventLike>, mallTransaction: Transaction, doNotOverrideIntegrity = false): Promise<{ storeId: string; eventsStore: EventsStore; storeEvent: EventLike; storeTransaction: unknown }> {
    let storeId = null;
    // add eventual missing id and get storeId from first streamId then
    if (eventData.id == null) {
      const [streamStoreId] = storeDataUtils.parseStoreIdAndStoreItemId(eventData.streamIds![0]);
      if (streamStoreId === storeDataUtils.AccountStoreId) {
        // Account events route to the account store; use stream ID as event ID
        // (account store extracts field name from the prefixed stream ID)
        storeId = storeDataUtils.AccountStoreId;
        eventData.id = eventData.streamIds![0];
      } else {
        storeId = storeDataUtils.isPassthroughStore(streamStoreId)
          ? storeDataUtils.LocalStoreId
          : streamStoreId;
        eventData.id = storeDataUtils.getFullItemId(storeId, cuid());
      }
    } else {
      // get storeId from event id
      [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(eventData.id);
    }
    // Tracking properties: an event the server writes itself (outside the
    // events API, which always sets all four) is stamped here, with
    // `SystemAccessId` as the author. Only missing values are filled. Raw
    // loads (`doNotOverrideIntegrity`) are stored as given.
    if (!doNotOverrideIntegrity) {
      eventData.created ??= Date.now() / 1000;
      eventData.modified ??= eventData.created;
      eventData.createdBy ??= SystemAccessId;
      eventData.modifiedBy ??= eventData.createdBy;
    }
    // set integrity, over the duration as the store will give it back
    eventsUtils.normaliseDurationToStored(eventData);
    if (eventData.integrity != null) {
      if (!doNotOverrideIntegrity) integrity.events.set(eventData);
    } else {
      integrity.events.set(eventData);
    }
    const storeEvent = eventsUtils.convertEventToStore(storeId, eventData);
    const eventsStore = this.eventsStores.get(storeId);
    const storeTransaction = mallTransaction
      ? await mallTransaction.getStoreTransaction(storeId)
      : null;
    return { storeId, eventsStore, storeEvent, storeTransaction };
  }

  // -------------- LOCAL SPECIFIC TO ACCOUNT & SYSTEM STREAMS ----- //

  async localRemoveAllNonAccountEventsForUser (userId: string): Promise<unknown> {
    const localEventsStore = this.eventsStores.get('local');
    return await localEventsStore.removeAllNonAccountEventsForUser(userId);
  }
}
/** The managed store holds no attachments (v1): refused with `invalid-operation`. */
function refuseManagedAttachments (storeId: string): void {
  if (storeId === storeDataUtils.ManagedStoreId) {
    throw errorFactory.invalidOperation('Attachments are not supported in the managed store');
  }
}

/**
 * The event as the store sees it: store-less ids and streamIds. Account stream
 * ids are accepted in local store events; any other stream of another store is
 * refused (events cannot move between stores).
 */
function toStoreEvent (storeId: string, newEventData: Partial<EventLike>): EventLike {
  const storeEvent = eventsUtils.convertEventToStore(storeId, newEventData);
  if (storeEvent?.streamIds) {
    const storeStreamIds: string[] = [];
    for (const fullStreamId of newEventData.streamIds!) {
      const [streamStoreId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(fullStreamId);
      if (streamStoreId !== storeId) {
        if (storeId === storeDataUtils.LocalStoreId &&
            streamStoreId === storeDataUtils.AccountStoreId) {
          storeStreamIds.push(storeStreamId);
          continue;
        }
        throw errorFactory.invalidRequestStructure('events cannot be moved to a different store', newEventData);
      }
      storeStreamIds.push(storeStreamId);
    }
    storeEvent.streamIds = storeStreamIds;
  }
  return storeEvent;
}

type StoreReadOptions = { sortAscending?: boolean };
type StoreReadMethod = 'get' | 'getStreamed';

/**
 * The store's events for `query`, as `get` returns them. A store that does not
 * implement `get` but implements `getStreamed` is read with `getStreamed`.
 */
async function readStoreEvents (eventsStore: EventsStore, userId: string, query: unknown, options: StoreReadOptions): Promise<unknown[]> {
  return await readWithFallback(eventsStore, 'get', 'getStreamed',
    async () => await eventsStore.get(userId, query, options),
    async () => await collect(await eventsStore.getStreamed(userId, query, options)));
}

/**
 * The store's events for `query` as a stream, as `getStreamed` returns them.
 * A store that does not implement `getStreamed` but implements `get` is read
 * with `get`, its events then sorted by time in the requested direction (as
 * `getStreamed` must return them: `events.get` merges the streams of several
 * stores by time). The sort is stable: events of equal time keep the order
 * `get` gave. `skip` and `limit` reach `get` as they reach `getStreamed`.
 */
async function readStoreEventsStreamed (eventsStore: EventsStore, userId: string, query: unknown, options: StoreReadOptions): Promise<ReadableType> {
  return await readWithFallback(eventsStore, 'getStreamed', 'get',
    async () => await eventsStore.getStreamed(userId, query, options),
    async () => {
      const events = await collect(await eventsStore.get(userId, query, options));
      return Readable.from(sortByTime(events, options?.sortAscending ? 1 : -1));
    });
}

/**
 * Reads with `primary`, or with `fallback` when the store does not implement
 * `primary` and implements `fallback`. Not implemented means: the method is the
 * SDK default of the core's copy of `@pryv/datastore` (checked without calling
 * it), or, for a store built with another copy (whose defaults are other
 * functions), it answered `unsupported-operation`. When the fallback answers
 * `unsupported-operation` too, the primary's error is the one thrown.
 */
async function readWithFallback<T> (eventsStore: EventsStore, primary: StoreReadMethod, fallback: StoreReadMethod, readPrimary: () => Promise<T>, readFallback: () => Promise<T>): Promise<T> {
  const fallbackImplemented = !isSdkDefault(eventsStore, fallback);
  if (isSdkDefault(eventsStore, primary) && fallbackImplemented) return await readFallback();
  try {
    return await readPrimary();
  } catch (err) {
    if (!fallbackImplemented || !isUnsupportedOperation(err)) throw err;
    try {
      return await readFallback();
    } catch (fallbackErr) {
      throw isUnsupportedOperation(fallbackErr) ? err : fallbackErr;
    }
  }
}

function isSdkDefault (eventsStore: EventsStore, method: StoreReadMethod): boolean {
  return typeof eventsStore?.[method] !== 'function' || eventsStore[method] === sdkUserEventsBase[method];
}

function isUnsupportedOperation (err: unknown): boolean {
  return err != null && (err as { id?: unknown }).id === ErrorIds.UnsupportedOperation;
}

/** An array of the items of an array, an iterable or an async iterable (a stream). */
async function collect (items: Iterable<unknown> | AsyncIterable<unknown>): Promise<unknown[]> {
  if (Array.isArray(items)) return items.slice();
  const res: unknown[] = [];
  for await (const item of items) res.push(item);
  return res;
}

/** Sorts `events` in place by numeric `time`, `sortDir` 1 ascending, -1 descending (stable). */
function sortByTime (events: unknown[], sortDir: 1 | -1): unknown[] {
  const time = (event: unknown) => Number((event as { time?: unknown })?.time);
  return events.sort((a, b) => {
    const diff = time(a) - time(b);
    // A missing or non-numeric time is left in place (the merge refuses it).
    return Number.isNaN(diff) ? 0 : sortDir * diff;
  });
}

export default MallUserEvents;
export { MallUserEvents };
