/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { EventMatchQuery } from 'utils';
const require = createRequire(import.meta.url);
const { pubsub } = require('messages');
const { eventMatchesQuery, matchesStreamQuery, accessMatchesQuery } = require('utils').eventMatchQuery;
const { isManagedStream, managedInStoreId, MANAGED_STORE_ID } = require('../accesses/managedStorePolicy.ts');
const { accessBaseId } = require('../accesses/refs.ts');
const { isHiddenStreamId } = require('../streams/hiddenRegions.ts') as typeof import('../streams/hiddenRegions.ts');

/**
 * The access an id names, whatever its version: an update answers a new
 * `<base>:<serial>` id, and a scope listing the id the access had before
 * must still match it.
 */
function accessKey (id: string): string {
  return accessBaseId(id) ?? id;
}

/**
 * Worker-local notification engine.
 *
 * Owns a single per-username subscription to `pubsub.scopedNotifications` and a
 * registry of subscribers (socket connections, webhooks). On each structured
 * change signal it evaluates every subscriber's standing scopes and delivers the
 * set of matched scope keys (never ids or content) to the subscriber's
 * transport adapter.
 *
 * The events predicate is the shared `eventMatchesQuery` (the same semantics
 * `events.get` uses), so an events scope is a standing `events.get` query.
 * Stream and access scopes use `matchesStreamQuery` and `accessMatchesQuery`.
 */

type ScopeKind = 'events' | 'streams' | 'accesses';

/** A single named scope a subscriber is watching. */
type Scope = { key: string; kind: ScopeKind; query: EventMatchQuery };

/**
 * A registered consumer of scoped notifications. `deliver` receives the set of
 * scope keys matched by one change; the adapter decides how to transmit them
 * (socket emit, webhook buffer, …).
 */
type Subscriber = {
  id: string;
  scopes: Scope[];
  deliver: (matchedKeys: string[]) => void;
  /**
   * Asked before delivering a change of the managed store: whether the
   * subscriber's access may still learn of it now. A prepared scope is bound
   * to the access as it was when prepared, and the user policy capping the
   * managed store can narrow since without any rescope. Without it, such a
   * change is delivered on the scope alone.
   */
  admit?: (payload: ScopedSignal) => Promise<boolean>;
};

type SignalledEvent = { id?: string; streamIds: string[]; type?: string; content?: unknown; clientData?: unknown };

/**
 * Structured payload carried on `pubsub.scopedNotifications`.
 * Events kind:
 *   - `previous`: the event as it was before an update; a scope matching
 *     either version is told (an update can take an event out of a scope);
 *   - `bulk`: many events of `event.streamIds` changed (a stream deletion past
 *     its per-event signals). Matched at stream level only, see `coversStream`.
 */
type ScopedSignal = {
  kind: ScopeKind;
  changeType?: string;
  bulk?: boolean;
  event?: SignalledEvent;
  previous?: SignalledEvent;
  stream?: { id: string; parentId?: string | null };
  access?: { id: string; type?: string; streamIds?: string[] };
};

/** The stream ids an events signal names: the event's, and its previous ones. */
function signalledStreamIds (payload: ScopedSignal): string[] {
  return [...(payload.event?.streamIds ?? []), ...(payload.previous?.streamIds ?? [])];
}

/** Whether a change signal concerns the managed store (an event or a stream of it). */
function touchesManagedStore (payload: ScopedSignal): boolean {
  if (payload.kind === 'events') return signalledStreamIds(payload).some((s) => isManagedStream(s));
  if (payload.kind === 'streams') return isManagedStream(payload.stream?.id) || isManagedStream(payload.stream?.parentId);
  return false;
}

/**
 * Whether a change signal names a stream of a hidden region (the event's
 * streams, its previous ones, or the stream and its parent): never delivered.
 */
function touchesHiddenRegion (payload: ScopedSignal): boolean {
  if (payload.kind === 'events') return signalledStreamIds(payload).some(isHiddenStreamId);
  if (payload.kind === 'streams') return isHiddenStreamId(payload.stream?.id) || isHiddenStreamId(payload.stream?.parentId);
  return false;
}

/**
 * The `bulk` rule: an events scope is told when one of its prepared stream
 * groups has EVERY `any` condition holding one of `streamIds`, whatever its
 * types, content or clientData conditions and its `not` conditions.
 * Every `any` condition, not one: a group holds the query's own `any`
 * (permission-checked, `*` expanded to the readable streams, forbidden
 * subtrees pruned) and one more `any` per `all` entry and per forced stream,
 * which are never permission-checked (they only narrow a per-event match).
 * Matching on one of them alone would tell an access of a stream it may not
 * read. So the scope is woken only when the signal also names a stream its
 * access may read; it may be woken for an event it could not have read (one
 * also in a stream it may not read). It learns no id, stream nor content,
 * which is no more than the coarse `eventsChanged` every access of the account
 * can already listen to. Known cost: a scope with an `all` entry or forced
 * streams is told by a bulk signal only when it names a stream of each
 * condition (past the cap the signal names every stream of the untold events,
 * so an event in all of them still wakes it).
 * A query without stream conditions covers nothing (fail closed; a prepared
 * events scope always has one).
 */
function coversStream (streamIds: string[], query: EventMatchQuery): boolean {
  const groups = query.streams;
  if (groups == null || groups.length === 0) return false;
  const ids = new Set(streamIds);
  for (const group of groups) {
    const anyConditions = (Array.isArray(group) ? group : [group]).filter((condition) => condition.any != null);
    if (anyConditions.length > 0 && anyConditions.every((condition) => condition.any!.some((id) => ids.has(id)))) return true;
  }
  return false;
}

/**
 * Whether `access` (an AccessLogic, permissions loaded) may learn of a
 * change of the managed store now: it reads one of the event's managed
 * streams, or lists the stream (or its parent). The `admit` check of the
 * subscribers.
 */
async function accessAdmitsManagedSignal (access: ManagedSignalAccess | null | undefined, payload: ScopedSignal): Promise<boolean> {
  if (access == null) return false;
  if (payload.kind === 'events') {
    for (const streamId of signalledStreamIds(payload)) {
      const inStoreId = managedInStoreId(streamId);
      if (inStoreId == null) continue;
      if (await access.canGetEventsOnStream(inStoreId, MANAGED_STORE_ID)) return true;
    }
    return false;
  }
  if (payload.kind === 'streams') {
    const { id, parentId } = payload.stream ?? {};
    if (typeof id === 'string' && await access.canListStream(id)) return true;
    return typeof parentId === 'string' && await access.canListStream(parentId);
  }
  return true;
}

type ManagedSignalAccess = {
  canGetEventsOnStream: (streamId: string, storeId: string) => Promise<boolean>;
  canListStream: (streamId: string) => Promise<boolean>;
};

class NotificationEngine {
  private readonly byUser: Map<string, Set<Subscriber>> = new Map();
  private readonly removers: Map<string, () => void> = new Map();

  /** Register a subscriber for `username`; opens the pubsub subscription lazily. */
  register (username: string, subscriber: Subscriber): void {
    let set = this.byUser.get(username);
    if (set == null) {
      set = new Set();
      this.byUser.set(username, set);
      const remover = pubsub.scopedNotifications.onAndGetRemovable(
        username,
        (payload: ScopedSignal) => this.onSignal(username, payload)
      );
      this.removers.set(username, remover);
    }
    set.add(subscriber);
  }

  /** Remove a subscriber; closes the pubsub subscription when none remain. */
  unregister (username: string, subscriber: Subscriber): void {
    const set = this.byUser.get(username);
    if (set == null) return;
    set.delete(subscriber);
    if (set.size === 0) {
      this.byUser.delete(username);
      const remover = this.removers.get(username);
      if (remover != null) {
        remover();
        this.removers.delete(username);
      }
    }
  }

  /** Number of subscribers currently registered for a username (test/introspection). */
  subscriberCount (username: string): number {
    return this.byUser.get(username)?.size ?? 0;
  }

  /** Handle one change signal: deliver matched keys to every interested subscriber. */
  onSignal (username: string, payload: ScopedSignal): void {
    const set = this.byUser.get(username);
    if (set == null || payload == null) return;
    // A change in a hidden region is told to no scope, whatever the scope
    // was prepared with (a stream created later, a grant held then).
    if (touchesHiddenRegion(payload)) return;
    let managed: boolean | null = null;
    for (const subscriber of set) {
      const matchedKeys = this.matchedKeys(subscriber, payload);
      if (matchedKeys.length === 0) continue;
      managed ??= touchesManagedStore(payload);
      if (managed && subscriber.admit != null) {
        // Never delivered when the check fails.
        subscriber.admit(payload).then((ok) => { if (ok) subscriber.deliver(matchedKeys); }, () => {});
        continue;
      }
      subscriber.deliver(matchedKeys);
    }
  }

  private matchedKeys (subscriber: Subscriber, payload: ScopedSignal): string[] {
    const keys: string[] = [];
    for (const scope of subscriber.scopes) {
      if (scope.kind !== payload.kind) continue;
      if (this.scopeMatches(scope, payload)) keys.push(scope.key);
    }
    return keys;
  }

  private scopeMatches (scope: Scope, payload: ScopedSignal): boolean {
    switch (scope.kind) {
      case 'events':
        if (payload.event == null) return false;
        if (payload.bulk === true) return coversStream(payload.event.streamIds, scope.query);
        return eventMatchesQuery(payload.event, scope.query) ||
          (payload.previous != null && eventMatchesQuery(payload.previous, scope.query));
      case 'streams': {
        // A changed stream matches if it (or its parent) falls within the
        // scope's (already access-bound, recursively-expanded) stream set. Using
        // the parent too lets a newly-created child match a watched parent scope.
        if (payload.stream == null) return false;
        const ids = [payload.stream.id];
        if (payload.stream.parentId != null) ids.push(payload.stream.parentId);
        return matchesStreamQuery(ids, scope.query.streams ?? []);
      }
      case 'accesses':
        return payload.access != null && accessMatchesQuery(payload.access, scope.query, accessKey);
      default:
        return false;
    }
  }
}

// One engine per worker process.
const notificationEngine = new NotificationEngine();

export default notificationEngine;
export { NotificationEngine, touchesManagedStore, accessAdmitsManagedSignal, coversStream };
export type { Subscriber, Scope, ScopeKind, ScopedSignal, ManagedSignalAccess };
