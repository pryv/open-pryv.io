/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pubsub } = require('messages');
const { getMall } = require('mall');
const sharedSecrets = require('shared-secrets');
const { isDeepStrictEqual } = require('node:util');

/** The fields of a changed event a scoped notification is matched on. */
type NotifiedEvent = {
  id?: string;
  streamIds?: string[];
  type?: string;
  content?: unknown;
  clientData?: unknown;
};

type ChangeType = 'change' | 'delete';

/**
 * Tell an account's listeners that one of its events changed, the same way
 * for an API write and for a write the core makes itself:
 *   - the coarse `eventsChanged` signal (legacy socket.io listeners and
 *     unscoped webhooks), always;
 *   - the scoped signal carrying the event's matchable fields, which the
 *     notification engine evaluates against the standing scopes of socket.io
 *     subscriptions and scoped webhooks. Each scope is bound to its access
 *     when it is registered and a subscriber only receives the keys of the
 *     scopes that matched, never the event itself.
 * A shared-secret item travels as any read returns it.
 * `previous`: the event as it was before an update. A scope it matched is
 * told too, so an update that takes the event out of a scope (other streams,
 * type, content) reaches the subscribers of that scope.
 */
function notifyEventChange (username: string, event: NotifiedEvent | null | undefined, changeType: ChangeType = 'change', previous?: NotifiedEvent | null): void {
  pubsub.notifications.emit(username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
  emitScopedEventChange(username, event, changeType, previous);
}

/** The matchable fields of an event, as the scoped signal carries them. */
function matchable (source: NotifiedEvent) {
  return {
    streamIds: source.streamIds ?? [],
    type: source.type,
    content: source.content,
    clientData: source.clientData
  };
}

/** The scoped half of `notifyEventChange`: nothing for an absent event. */
function emitScopedEventChange (username: string, event: NotifiedEvent | null | undefined, changeType: ChangeType, previous?: NotifiedEvent | null): void {
  const source = sharedSecrets.redactForRead(event) as NotifiedEvent | null | undefined;
  if (source == null) return;
  const signal: { kind: 'events'; changeType: ChangeType; event: NotifiedEvent; previous?: NotifiedEvent } = {
    kind: 'events',
    changeType,
    event: { id: source.id, ...matchable(source) }
  };
  const before = previous == null ? null : sharedSecrets.redactForRead(previous) as NotifiedEvent | null | undefined;
  if (before != null) {
    const fields = matchable(before);
    // Only when it differs: otherwise it matches exactly the scopes the event does.
    if (!isDeepStrictEqual(fields, matchable(signal.event))) signal.previous = fields;
  }
  pubsub.scopedNotifications.emit(username, signal);
}

/**
 * One signal for many events of the given streams (a stream deletion past its
 * per-event signals): the engine matches it at stream level, to every scope
 * covering one of `streamIds` (see the engine's `bulk` rule). It carries no
 * event id, type nor content.
 */
function emitBulkEventsChange (username: string, streamIds: string[]): void {
  if (streamIds.length === 0) return;
  pubsub.scopedNotifications.emit(username, {
    kind: 'events',
    changeType: 'bulk',
    bulk: true,
    event: { streamIds }
  });
}

type ReadStoredEvent = (userId: string, eventId: string) => Promise<(NotifiedEvent & { deleted?: unknown }) | null | undefined>;
type NotifierLogger = {
  debug?: (msg: string, ...args: unknown[]) => void;
  warn?: (msg: string, ...args: unknown[]) => void;
};
type StoredEventChangeNotifier = (user: { id: string; username: string }, eventId: string | null | undefined) => Promise<void>;

/**
 * For a write the core makes outside an API call (the CMC handlers' inbox
 * copies and status stamps): the caller names the event it changed, by id
 * alone or as it holds it in memory (where a token the stored row was cleared
 * of may still sit). The coarse signal goes at once, as it always did; the
 * scoped one is built from the row as stored, read back by id, so it carries
 * what an API write of that row carries. A row gone meanwhile (or a failed
 * read) leaves the coarse signal alone. Never throws; the returned promise
 * settles once the scoped signal went (or was given up).
 * Deliberately, the scoped payload is the row at read time, not at write
 * time: two stamps in quick succession may both carry the later content (a
 * scope on a transient value can be skipped, one on the final value told
 * twice); the last signal always reads a state at least as new as its write.
 * A failed read is logged at `warn`: scoped listeners then miss that write.
 * With `coarse: false`, the scoped signal only: for a caller that sends the
 * coarse one itself, once per call.
 */
function createStoredEventChangeNotifier (readStoredEvent: ReadStoredEvent, logger?: NotifierLogger, opts: { coarse?: boolean } = {}): StoredEventChangeNotifier {
  const coarse = opts.coarse !== false;
  return function notifyStoredEventChange (user: { id: string; username: string }, eventId: string | null | undefined): Promise<void> {
    if (coarse) {
      try {
        pubsub.notifications.emit(user.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
      } catch (err: unknown) {
        logger?.debug?.('event change notification failed', { eventId, error: String((err as Error)?.message ?? err) });
      }
    }
    if (typeof eventId !== 'string' || eventId.length === 0) return Promise.resolve();
    return (async () => {
      try {
        const stored = await readStoredEvent(user.id, eventId);
        if (stored != null && stored.deleted == null) emitScopedEventChange(user.username, stored, 'change');
      } catch (err: unknown) {
        logger?.warn?.('event change notification: the changed event could not be read back, no scoped signal', { eventId, error: String((err as Error)?.message ?? err) });
      }
    })();
  };
}

/**
 * A stored-event notifier reading the row back through the mall, for a
 * method or helper that writes an event and holds no notifier of its own.
 */
function createMallEventChangeNotifier (logger?: NotifierLogger, opts: { coarse?: boolean } = {}): StoredEventChangeNotifier {
  return createStoredEventChangeNotifier(async (userId: string, eventId: string) => (await getMall()).events.getOne(userId, eventId), logger, opts);
}

/**
 * The same, for a write with no request to name the account (the retry loop,
 * the member sweep): the username is looked up from the user id. Never throws.
 */
function notifierByUserId (notifyStored: StoredEventChangeNotifier, usernameFor: (userId: string) => Promise<string | null | undefined>) {
  return function notifyEventChanged (userId: string, event: { id?: string } | null | undefined): void {
    Promise.resolve()
      .then(() => usernameFor(userId))
      .then((username) => {
        if (username != null) return notifyStored({ id: userId, username }, event?.id);
      })
      .catch(() => { /* notify is best-effort */ });
  };
}

/**
 * The scoped notifier the business layer's writes go through (see
 * `business/src/notifications/coreEventChanges.ts`): a written event is told
 * from the row as stored, read back by id, as for `notifierByUserId`; a
 * deleted one from the event as it was, as `events.delete` tells it. The
 * username is looked up from the user id. The scoped signal only, one per
 * write: the method that made the writes sends the coarse one, once, as an
 * events API call does. Never throws. The signals of one entry are not
 * ordered between a write and a deletion (the deletion's path does no read
 * back): harmless, a subscriber gets scope keys and reads again.
 */
function coreEventChangeNotifier (usernameFor: (userId: string) => Promise<string | null | undefined>, logger?: NotifierLogger) {
  const notifyWritten = notifierByUserId(createMallEventChangeNotifier(logger, { coarse: false }), usernameFor);
  return function notifyCoreEventChange (userId: string, event: NotifiedEvent | null | undefined, changeType: ChangeType): void {
    if (changeType !== 'delete') return notifyWritten(userId, event);
    Promise.resolve()
      .then(() => usernameFor(userId))
      .then((username) => {
        if (username != null) emitScopedEventChange(username, event, 'delete');
      })
      .catch(() => { /* notify is best-effort */ });
  };
}

export { notifyEventChange, emitScopedEventChange, emitBulkEventsChange, createStoredEventChangeNotifier, createMallEventChangeNotifier, notifierByUserId, coreEventChangeNotifier };
export type { NotifiedEvent };
