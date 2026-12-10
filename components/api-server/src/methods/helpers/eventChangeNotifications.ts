/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pubsub } = require('messages');
const sharedSecrets = require('shared-secrets');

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
 */
function notifyEventChange (username: string, event: NotifiedEvent | null | undefined, changeType: ChangeType = 'change'): void {
  pubsub.notifications.emit(username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
  emitScopedEventChange(username, event, changeType);
}

/** The scoped half of `notifyEventChange`: nothing for an absent event. */
function emitScopedEventChange (username: string, event: NotifiedEvent | null | undefined, changeType: ChangeType): void {
  const source = sharedSecrets.redactForRead(event) as NotifiedEvent | null | undefined;
  if (source == null) return;
  pubsub.scopedNotifications.emit(username, {
    kind: 'events',
    changeType,
    event: {
      id: source.id,
      streamIds: source.streamIds ?? [],
      type: source.type,
      content: source.content,
      clientData: source.clientData
    }
  });
}

type ReadStoredEvent = (userId: string, eventId: string) => Promise<(NotifiedEvent & { deleted?: unknown }) | null | undefined>;
type DebugLogger = { debug?: (msg: string, ...args: unknown[]) => void };

/**
 * For a write the core makes outside an API call (the CMC handlers' inbox
 * copies and status stamps): the caller names the event it changed, by id
 * alone or as it holds it in memory (where a token the stored row was cleared
 * of may still sit). The coarse signal goes at once, as it always did; the
 * scoped one is built from the row as stored, read back by id, so it carries
 * what an API write of that row carries. A row gone meanwhile (or a failed
 * read) leaves the coarse signal alone. Never throws; the returned promise
 * settles once the scoped signal went (or was given up).
 */
function createStoredEventChangeNotifier (readStoredEvent: ReadStoredEvent, logger?: DebugLogger) {
  return function notifyStoredEventChange (user: { id: string; username: string }, eventId: string | null | undefined): Promise<void> {
    try {
      pubsub.notifications.emit(user.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
    } catch (err: unknown) {
      logger?.debug?.('event change notification failed', { eventId, error: String((err as Error)?.message ?? err) });
    }
    if (typeof eventId !== 'string' || eventId.length === 0) return Promise.resolve();
    return (async () => {
      try {
        const stored = await readStoredEvent(user.id, eventId);
        if (stored != null && stored.deleted == null) emitScopedEventChange(user.username, stored, 'change');
      } catch (err: unknown) {
        logger?.debug?.('event change notification: no scoped signal', { eventId, error: String((err as Error)?.message ?? err) });
      }
    })();
  };
}

export { notifyEventChange, createStoredEventChangeNotifier };
export type { NotifiedEvent };
