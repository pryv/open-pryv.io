/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Rules every engine's managed store applies the same way on top of its
 * events and streams implementation (see
 * ../interfaces/managedStorage/ManagedStorage.ts).
 */
import ds from '@pryv/datastore';
import type { RetainedEventsQuery } from '../interfaces/managedStorage/ManagedStorage.ts';

type ErrorMaker = (message: string, data?: unknown) => Error;

type AnyFn = (...args: unknown[]) => Promise<unknown>;
/** The fields of an event these rules read. */
type EventLike = { id?: string, type?: unknown, attachments?: unknown };
/** The fields of a stream these rules read. */
type StreamLike = { id?: string, parentId?: string | null, children?: StreamLike[] };

/**
 * An `invalid-operation` error. In the server the data store errors carry the
 * API factory's methods (see the mall); alone, an engine falls back on the
 * SDK's `unsupported-operation`.
 */
function invalidOperation (message: string, data?: unknown): Error {
  // Read at call time: the server adds the API factory's methods after load.
  const errors = ds.errors as unknown as Record<string, ErrorMaker | undefined>;
  const make = errors.invalidOperation ?? errors.unsupportedOperation!;
  return make(message, data);
}

function isSeriesType (type: unknown): boolean {
  return typeof type === 'string' && type.startsWith('series:');
}

function hasAttachments (event: EventLike | null | undefined): boolean {
  return Array.isArray(event?.attachments) && (event!.attachments as unknown[]).length > 0;
}

function refuseUnsupported (event: EventLike | null | undefined): void {
  if (event == null) return;
  if (isSeriesType(event.type)) {
    throw invalidOperation('High-frequency series events are not supported in the managed store', { type: event.type });
  }
  if (hasAttachments(event)) {
    throw invalidOperation('Attachments are not supported in the managed store', { id: event.id });
  }
}

/**
 * Refuses, in place on the given events implementation, what the managed
 * store does not hold in v1: attachments and high-frequency series types.
 */
function applyManagedEventRules<T extends Record<string, unknown>> (userEvents: T): T {
  const events = userEvents as unknown as Record<string, AnyFn>;
  const create = events.create;
  events.create = async function (this: unknown, userId: unknown, event: unknown, ...rest: unknown[]) {
    refuseUnsupported(event as EventLike);
    return await create.call(this, userId, event, ...rest);
  };
  const update = events.update;
  events.update = async function (this: unknown, userId: unknown, eventData: unknown, ...rest: unknown[]) {
    refuseUnsupported(eventData as EventLike);
    return await update.call(this, userId, eventData, ...rest);
  };
  const updateWithMerge = events.updateWithMerge;
  if (typeof updateWithMerge === 'function') {
    events.updateWithMerge = async function (this: unknown, userId: unknown, eventId: unknown, merge: unknown, ...rest: unknown[]) {
      // The refusal is kept aside and the store writes nothing (merge answers
      // null): thrown from inside, the engine would report it as unexpected.
      let refusal: unknown = null;
      const checkedMerge = (stored: EventLike): EventLike | null => {
        const next = (merge as (s: EventLike) => EventLike | null)(stored);
        try {
          refuseUnsupported(next);
        } catch (err) {
          refusal = err;
          return null;
        }
        return next;
      };
      const res = await updateWithMerge.call(this, userId, eventId, checkedMerge, ...rest);
      if (refusal != null) throw refusal;
      return res;
    };
  }
  for (const method of ['addAttachment', 'getAttachment', 'deleteAttachment']) {
    events[method] = async function () {
      throw invalidOperation('Attachments are not supported in the managed store');
    };
  }
  return userEvents;
}

/** The mall hands a stream placed under the store root a parent id `*`: stored as a root. */
function rootParentToNull (stream: unknown): unknown {
  const s = stream as StreamLike | null;
  if (s != null && s.parentId === '*') return Object.assign({}, s, { parentId: null });
  return stream;
}

/** Applies, in place on the given streams implementation, the managed store's stream rules. */
function applyManagedStreamRules<T extends Record<string, unknown>> (userStreams: T): T {
  const streams = userStreams as unknown as Record<string, AnyFn>;
  for (const method of ['create', 'update']) {
    const original = streams[method];
    streams[method] = async function (this: unknown, userId: unknown, streamData: unknown, ...rest: unknown[]) {
      return await original.call(this, userId, rootParentToNull(streamData), ...rest);
    };
  }
  return userStreams;
}

/** The ids of the given streams and of all their descendants, found in a tree. */
function expandStreamIds (tree: StreamLike[], ids: string[]): string[] {
  const wanted = new Set(ids);
  const out = new Set<string>();
  const walk = (nodes: StreamLike[] | undefined, inside: boolean): void => {
    for (const node of nodes ?? []) {
      const here = inside || wanted.has(node.id as string);
      if (here) out.add(node.id as string);
      walk(node.children as StreamLike[] | undefined, here);
    }
  };
  walk(tree, false);
  return [...out];
}

/**
 * The store query and options for `events.get` from a retained-events query:
 * every state but deleted; `streams` expanded to descendants. `empty`: the
 * streams asked for do not exist, the answer is no event (never everything).
 */
function retainedEventsStoreQuery (tree: StreamLike[], query: RetainedEventsQuery = {}): { storeQuery: Record<string, unknown>, storeOptions: Record<string, unknown>, empty: boolean } {
  const storeQuery: Record<string, unknown> = { state: 'all' };
  let empty = false;
  if (query.streams != null && query.streams.length > 0) {
    const ids = expandStreamIds(tree, query.streams);
    if (ids.length === 0) empty = true;
    storeQuery.streams = [[{ any: ids }]];
  }
  if (query.types != null && query.types.length > 0) storeQuery.types = query.types;
  if (query.fromTime != null) storeQuery.fromTime = query.fromTime;
  if (query.toTime != null) storeQuery.toTime = query.toTime;
  const storeOptions: Record<string, unknown> = {
    sortAscending: query.sortAscending === true,
    limit: query.limit ?? null,
    skip: query.skip ?? null
  };
  return { storeQuery, storeOptions, empty };
}

/**
 * Flat stream rows reordered so that a parent comes before its children,
 * otherwise in their input order (rows whose parent is not in the list,
 * deletion records included, keep their place): an engine computing a
 * stream's path from its parent's needs the parent written first.
 */
function parentsFirst<T extends { id?: string, parentId?: string | null }> (streams: T[]): T[] {
  const byId = new Map<string, T>();
  for (const s of streams) if (typeof s.id === 'string') byId.set(s.id, s);
  const out: T[] = [];
  const placed = new Set<T>();
  const visiting = new Set<T>();
  const place = (s: T): void => {
    if (placed.has(s) || visiting.has(s)) return;
    visiting.add(s);
    const parent = s.parentId != null ? byId.get(s.parentId) : undefined;
    if (parent != null && parent !== s) place(parent);
    visiting.delete(s);
    placed.add(s);
    out.push(s);
  };
  for (const s of streams) place(s);
  return out;
}

/** No attachments in the managed store: the events implementation's file storage does nothing. */
const NO_EVENT_FILES = Object.freeze({
  async removeAllForEvent (): Promise<void> {},
  async removeAllForUser (): Promise<void> {},
  async getFileStorageInfos (): Promise<number> { return 0; }
});

export { applyManagedEventRules, applyManagedStreamRules, expandStreamIds, retainedEventsStoreQuery, parentsFirst, NO_EVENT_FILES, invalidOperation };
