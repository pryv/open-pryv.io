/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account DataStore adapter.
 *
 * Thin pryv-datastore wrapping baseStorage's account fields.
 * Exposes account metadata (email, language, phone, etc.) as streams/events
 * through the standard Mall DataStore interface.
 *
 * Stream tree comes from system streams config (read-only).
 * Events map to account fields in userAccountStorage.
 *
 * Usage:
 *   const { accountStore } = require('storages/datastores/account/index.ts');
 *   mall.addStore(accountStore, { id: 'account', name: 'Account', settings: {} });
 *   // at init the mall sets settings.streamTree: the account system streams
 *   // subtree from config
 */

import { createRequire } from 'node:module';
import type { DerivedField } from './AccountUserEvents.ts';
const require = createRequire(import.meta.url);

const ds = require('@pryv/datastore');
const { CONTENT_QUERY_SUPPORT } = require('../../shared/contentQueryConditions.ts');
const AccountUserStreams = require('./AccountUserStreams.ts');
const AccountUserEvents = require('./AccountUserEvents.ts');

interface SystemStream {
  id: string;
  type?: string;
  children?: SystemStream[];
  [k: string]: unknown;
}

interface UserAccountStorageLike {
  _clearAll: (userId: string) => Promise<void>;
  [k: string]: unknown;
}

interface InitParams {
  settings?: { streamTree?: SystemStream[]; [k: string]: unknown };
  [k: string]: unknown;
}

let userAccountStorage: UserAccountStorageLike | null = null;
let fieldStreamMap: Map<string, SystemStream> | null = null;
// Derived (read-only, computed) account events, by field name. Filled by the
// layer that owns their logic; read by reference, so registering before or
// after init works.
const derivedFields: Map<string, DerivedField> = new Map();

// Lazy accessor for userAccountStorage (avoids circular deps)
async function getStorage (): Promise<UserAccountStorageLike> {
  if (!userAccountStorage) {
    const { getUserAccountStorage } = require('storage');
    userAccountStorage = await getUserAccountStorage();
  }
  return userAccountStorage!;
}

/**
 * Register a derived account event `fieldName`: computed at read time from the
 * base field's event, returned in the base field's stream (see
 * AccountUserEvents `create`).
 */
function registerDerivedField (fieldName: string, definition: DerivedField): void {
  derivedFields.set(fieldName, definition);
}

const accountStore = (ds.createDataStore as (impl: unknown) => unknown)({
  async init (this: { streams: unknown; events: unknown }, params: InitParams) {
    const { settings } = params;
    if (!settings || !settings.streamTree) {
      throw new Error('accountStore requires settings.streamTree (system streams config)');
    }

    // Clone the stream tree: AccountUserStreams.cleanStreamTree() mutates in place
    const streamTree = structuredClone(settings.streamTree);

    // Build the field → stream config map from the original (pre-clean) tree
    fieldStreamMap = buildFieldStreamMap(streamTree);

    // AccountUserStreams gets its own copy (it mutates via cleanStreamTree)
    this.streams = AccountUserStreams.create(structuredClone(streamTree));
    this.events = AccountUserEvents.create(fieldStreamMap, getStorage, derivedFields);

    return this;
  },

  streams: null,
  events: null,

  supports () { return CONTENT_QUERY_SUPPORT; },

  async deleteUser (userId: string) {
    // Through the accessor: a process that has not read any account field yet
    // (a failed first registration) still clears them.
    await (await getStorage())._clearAll(userId);
  },

  async getUserStorageInfos (_userId: string) {
    return {};
  }
});

export { accountStore, registerDerivedField };
export default accountStore;

/**
 * Build a map of fieldName → stream config for the streams that represent
 * actual account fields, not parent containers.
 *
 * A field stream is one whose type is not 'none/none', whether or not it has
 * children (its children are walked too).
 */
function buildFieldStreamMap (streamTree: SystemStream[]): Map<string, SystemStream> {
  const map = new Map<string, SystemStream>();
  collectLeaves(streamTree);
  return map;

  function collectLeaves (streams: SystemStream[]) {
    for (const s of streams) {
      if (s.children && s.children.length > 0) {
        collectLeaves(s.children);
      }
      if (s.type !== 'none/none') {
        // Extract unprefixed field name from stream id
        // ':_system:language' → 'language', ':system:email' → 'email'
        const fieldName = extractFieldName(s.id);
        map.set(fieldName, s);
      }
    }
  }
}

/**
 * Extract the unprefixed field name from a system stream ID.
 * ':_system:language' → 'language'
 * ':system:email' → 'email'
 * 'email' → 'email' (already unprefixed)
 */
function extractFieldName (streamId: string): string {
  const lastColon = streamId.lastIndexOf(':');
  if (lastColon >= 0) {
    return streamId.substring(lastColon + 1);
  }
  return streamId;
}
