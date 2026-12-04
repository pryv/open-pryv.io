/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import * as storages from 'storages';
import { getUsersRepository } from 'business/src/users/index.ts';
import { ManagedStoreId, parseStoreIdAndStoreItemId, canonicalStreamId } from 'mall/src/helpers/storeDataUtils.ts';
import { convertEventFromStore } from 'mall/src/helpers/eventsUtils.ts';
import { addStoreIdPrefixToStreams } from 'mall/src/helpers/streamsUtils.ts';
import type { ManagedStorage, RetentionRecord, RetainedEventsQuery } from 'storages/interfaces/managedStorage/ManagedStorage.ts';
import type { StoredEvent, StoredStream } from 'storages/interfaces/_shared/domain.ts';

/**
 * The retained data of erased accounts (their managed data kept under a
 * retention record), for the `/system/admin/managed-storage/retained/*`
 * methods and the retention pass. Every reader goes through `retainedOf` /
 * `listRetainedRecords` (the retention and orphan passes through
 * `isLiveAccount`): an id that is a live account of this core (restored
 * over data retained under its id) is never retained data, and an id that
 * cannot be checked counts as live (nothing read nor purged).
 *
 * Ids and stream ids are answered as the API shows them (`:_managed:...`).
 */

/**
 * A user id as the store names its data: never a path, never a pattern. The
 * backup format's account-id rule (3 to 64 characters, see
 * FilesystemBackupWriter): an id the routes or the orphan pass take is one a
 * whole-core backup can write.
 */
const USER_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;

export type RetainedView = {
  userId: string;
  deletedAt: number;
  retainedAt: number | null;
  coreId: string | null;
  usernameHash: string | null;
  usernameHashKeyId: string | null;
  /** `orphan`: adopted by the orphan pass; null: written by the account erasure. */
  origin: string | null;
  /** Orphans: `ledger` or `adoption` (where `deletedAt` comes from); null otherwise. */
  deletedAtSource: string | null;
  streams: number;
  events: number;
};

export function managedStorage (): ManagedStorage {
  return storages.managedStore as ManagedStorage;
}

export function isUserIdForm (userId: unknown): userId is string {
  return typeof userId === 'string' && USER_ID_RE.test(userId);
}

/** Whether `userId` is an account of this core (true when that cannot be read: fail closed). */
export async function isLiveAccount (userId: string): Promise<boolean> {
  try {
    const usersRepository = await getUsersRepository();
    return (await usersRepository.getUsernameForUserId(userId)) != null;
  } catch {
    return true;
  }
}

/** The retention record of `userId`, or null (none, a live account, an id of another form). */
export async function retainedOf (userId: unknown): Promise<RetentionRecord | null> {
  if (!isUserIdForm(userId)) return null;
  const record = await managedStorage().getRetained(userId);
  if (record == null || await isLiveAccount(userId)) return null;
  return record;
}

const str = (v: unknown): string | null => typeof v === 'string' ? v : null;

export async function viewOf (record: RetentionRecord): Promise<RetainedView> {
  const counts = await managedStorage().countUserData(record.userId);
  return {
    userId: record.userId,
    deletedAt: record.deletedAt,
    retainedAt: typeof record.retainedAt === 'number' ? record.retainedAt : null,
    coreId: str(record.coreId),
    usernameHash: str(record.usernameHash),
    usernameHashKeyId: str(record.usernameHashKeyId),
    origin: str(record.origin),
    deletedAtSource: str(record.deletedAtSource),
    streams: counts.streams,
    events: counts.events
  };
}

/** The records (live accounts left out), oldest erasure first. */
export async function listRetainedRecords (): Promise<RetentionRecord[]> {
  const out: RetentionRecord[] = [];
  for (const record of await managedStorage().listRetained()) {
    if (!isUserIdForm(record.userId) || await isLiveAccount(record.userId)) continue;
    out.push(record);
  }
  return out;
}

/** The stream tree of a retained account, ids as the API shows them. */
export async function retainedStreams (userId: string): Promise<StoredStream[]> {
  const streams = await managedStorage().getRetainedStreams(userId);
  addStoreIdPrefixToStreams(ManagedStoreId, streams as unknown as Parameters<typeof addStoreIdPrefixToStreams>[1]);
  return streams;
}

/** The events of a retained account (query of in-store ids), ids as the API shows them. */
export async function retainedEvents (userId: string, query: RetainedEventsQuery): Promise<StoredEvent[]> {
  const events = await managedStorage().getRetainedEvents(userId, query);
  return events.map((e) => convertEventFromStore(ManagedStoreId, e as unknown as Parameters<typeof convertEventFromStore>[1]) as unknown as StoredEvent);
}

/**
 * The in-store id of a stream id given as the API shows it (`:_managed:x`,
 * alias spellings included); `*` for the store root; null for an id of
 * another store.
 */
export function inStoreStreamId (id: string): string | null {
  const [storeId, itemId] = parseStoreIdAndStoreItemId(canonicalStreamId(id));
  return storeId === ManagedStoreId ? itemId : null;
}
