/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';

import type { Mall as MallContract, MallEvents, MallStreams, DataStore, StoreDescription } from './types.ts';
import type { EventCountQuery, EventSizeCaps, EventSizes, LocalUsage, UsageBounds } from '../../../storages/interfaces/_shared/types.ts';
const require = createRequire(import.meta.url);

const storeDataUtils = require('./helpers/storeDataUtils.ts');
const MallUserStreams = require('./MallUserStreams.ts').default;
const MallUserEvents = require('./MallUserEvents.ts').default;
const MallTransaction = require('./MallTransaction.ts').default;
const { getLogger } = require('@pryv/boiler');
const { LOCAL_USAGE_METHODS } = require('business/src/limits/accountLimits.ts') as typeof import('business/src/limits/accountLimits.ts');
const eventsUtils = require('./helpers/eventsUtils.ts');

type IntegrityModule = { events: { compute (e: unknown): { integrity: string } } };

/**
 * Storage for streams and events.
 * Under the hood, manages the different data stores (built-in and custom),
 * dispatching data requests for each one.
 *
 * Canonical contract: `Mall` in ./types.ts; import that type, not a local
 * `MallLike` view.
 */
class Mall implements MallContract {
  storesById: Map<string, DataStore> = new Map();
  storeDescriptionsByStore: Map<DataStore, StoreDescription> = new Map();
  /**
   * Contains the list of stores included in star permissions.
   */
  includedInStarPermissions: string[] = [];

  _events!: MallEvents;
  _streams!: MallStreams;

  initialized = false;

  get streams (): MallStreams {
    return this._streams;
  }

  get events (): MallEvents {
    return this._events;
  }

  /**
   * Register a DataStore
   */
  addStore (store: DataStore, storeDescription: StoreDescription) {
    if (this.initialized) { throw new Error('Sources cannot be added after init()'); }
    this.storesById.set(storeDescription.id, store);
    this.storeDescriptionsByStore.set(store, storeDescription);
    if (storeDescription.includeInStarPermission) {
      this.includedInStarPermissions.push(storeDescription.id);
    }
  }

  async init () {
    if (this.initialized) { throw new Error('init() can only be called once.'); }
    this.initialized = true;
    // placed here otherwise create a circular dependency .. pfff
    const { getUserAccountStorage } = require('storage');
    const userAccountStorage = await getUserAccountStorage();
    const { integrity } = require('business');

    // Pre-compute system streams data so engines don't need the serializer
    const accountStreams = require('business/src/system-streams/index.ts');
    await accountStreams.init();
    const systemStreams = {
      accountStreamIds: Object.keys(accountStreams.accountMap)
    };

    // Build account store stream tree from system streams config (includes type info)
    const { treeUtils } = require('utils');
    const accountRoot = treeUtils.findById(accountStreams.allAsTree, ':_system:account');

    for (const [storeId, store] of this.storesById) {
      const storeKeyValueData = userAccountStorage.getKeyValueDataForStore(storeId);
      const params: Record<string, unknown> = {
        ...this.storeDescriptionsByStore.get(store),
        storeKeyValueData,
        logger: getLogger(`mall:${storeId}`),
        integrity: { setOnEvent: getEventIntegrityFn(storeId, integrity) }
      };
      if (storeId === 'local') {
        params.systemStreams = systemStreams;
      }
      if (storeId === 'account' && accountRoot) {
        const streamTree = [structuredClone(accountRoot)];
        params.settings = Object.assign({}, params.settings as Record<string, unknown> | undefined, { streamTree });
      }
      await store.init(params);
    }
    this._streams = new MallUserStreams(this);
    this._events = new MallUserEvents(this);
    return this;
  }

  async deleteUser (userId: string) {
    for (const [storeId, store] of this.storesById) {
      try {
        await store.deleteUser(userId);
      } catch (error) {
        storeDataUtils.throwAPIError(error, storeId);
      }
    }
  }

  /**
   * Storage information per store id (stores without `getUserStorageInfos` are left out).
   */
  async getUserStorageInfos (userId: string) {
    const storageInfos: Record<string, unknown> = { };
    for (const [storeId, store] of this.storesById) {
      try {
        if (store.getUserStorageInfos != null) {
          // undocumented feature of DataStore, skip if not implemented
          storageInfos[storeId] = await store.getUserStorageInfos(userId);
        }
      } catch (error) {
        storeDataUtils.throwAPIError(error, storeId);
      }
    }
    return storageInfos;
  }

  missingLocalUsageMethods (): string[] {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    return LOCAL_USAGE_METHODS.filter((method) => typeof store[method] !== 'function');
  }

  /**
   * What the account holds in its local store against its quotas (live events,
   * bytes of the files attached to them): only the figures `bounds` asks for.
   */
  async localUsage (userId: string, bounds: UsageBounds): Promise<LocalUsage> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    try {
      if (store.getLocalUsage == null) throw new Error('the local store reports no usage');
      return await store.getLocalUsage(userId, bounds);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  /** Live events of the local store matching `query`, counted up to `max` + 1. */
  async countLocalEvents (userId: string, query: EventCountQuery, max: number): Promise<number> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    try {
      if (store.countLocalEvents == null) throw new Error('the local store counts no events');
      return await store.countLocalEvents(userId, query, max);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  /**
   * Of `userIds`, those holding in the local store a live event of `type`
   * without a positive duration or ended by `now`; null when the local store
   * cannot tell (the caller then looks at every account).
   */
  async usersWithLapsedLocalEvents (userIds: string[], type: string, now: number): Promise<string[] | null> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    if (typeof store.listUsersWithLapsedEvents !== 'function') return null;
    try {
      return await store.listUsersWithLapsedEvents(userIds, type, now);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  /**
   * Of `userIds`, those holding in the local store an event deletion record
   * deleted before `before` (pryv seconds); null when the local store cannot
   * tell (the caller then looks at every account).
   */
  async usersWithLocalDeletionsBefore (userIds: string[], before: number): Promise<string[] | null> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    if (typeof store.listUsersWithDeletionsBefore !== 'function') return null;
    try {
      return await store.listUsersWithDeletionsBefore(userIds, before);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  /**
   * Removes from the local store the account's oldest event deletion records
   * deleted before `before` (pryv seconds), at most `limit`, with their
   * version rows and the files still attached to them; null when the local
   * store cannot remove them.
   */
  async removeLocalDeletionsBefore (userId: string, before: number, limit: number): Promise<{ records: number; versions: number } | null> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    if (typeof store.removeDeletionsBefore !== 'function') return null;
    try {
      return await store.removeDeletionsBefore(userId, before, limit);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  /** Field sizes of the live events of the local store, against `caps`. */
  async localSizes (userId: string, caps: EventSizeCaps): Promise<EventSizes> {
    const store = this.storesById.get(storeDataUtils.LocalStoreId)!;
    try {
      if (store.getLocalSizes == null) throw new Error('the local store reports no sizes');
      return await store.getLocalSizes(userId, caps);
    } catch (error) {
      return storeDataUtils.throwAPIError(error, storeDataUtils.LocalStoreId);
    }
  }

  async newTransaction () {
    return new MallTransaction(this);
  }
}
export default Mall;
export { Mall };

/**
 * Get store-specific integrity calculation function
*/
function getEventIntegrityFn (storeId: string, integrity: IntegrityModule) {
  return function setIntegrityForEvent (storeEventData: Record<string, unknown>) {
    const event = eventsUtils.convertEventFromStore(storeId, storeEventData);
    storeEventData.integrity = integrity.events.compute(event).integrity;
  };
}
