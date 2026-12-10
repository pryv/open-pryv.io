/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { pubsub, SERIES_DELETE_EVENTID_USERNAME, SERIES_UPDATE_EVENTID_USERNAME } from 'messages';
import { emitScopedEventChange, emitBulkEventsChange } from './eventChangeNotifications.ts';
import type { NotifiedEvent } from './eventChangeNotifications.ts';

/**
 * At most this many per-event scoped signals for one `streams.delete` call;
 * the events past it are announced by one bulk signal. A code constant, held
 * in an object so the tests can lower it.
 */
const streamDeleteNotifyLimits = { maxScopedEventSignals: 100 };

type DeleteLogger = { warn?: (msg: string, ...args: unknown[]) => void };

type StreamDeleteNotifier = {
  /**
   * An event the deletion wrote: moved to the parent or detached from the
   * deleted streams (`change`, the event as written), or deleted (`delete`,
   * the event as read, its former streams).
   */
  event: (event: NotifiedEvent, changeType: 'change' | 'delete') => void;
  /** Once every event is written, before the streams go: the bulk signal, when one is due. */
  finish: () => void;
};

/**
 * The scoped notifications of the events a `streams.delete` moves, detaches
 * or deletes (the coarse `eventsChanged` stays the caller's, once per call):
 *   - one scoped signal per event, as an events write sends it, up to
 *     `maxScopedEventSignals`;
 *   - then one bulk signal (stream-level match) naming the deleted streams
 *     and the streams the events past the cap hold. It is also sent, below
 *     the cap, when an event left the deleted streams alive (moved to the
 *     parent, or kept on its other streams): a scope on a deleted stream is
 *     then told once that its events went, before it stops matching.
 * A series event also sends its series message, whatever the cap, as
 * events.delete and events.update do (its points are dropped on a delete,
 * its cached metadata forgotten on a move).
 * Never throws: a failed notification never fails the deletion.
 */
function createStreamDeleteNotifier (username: string, deletedStreamIds: string[], logger?: DeleteLogger): StreamDeleteNotifier {
  let told = 0;
  let leftAlive = false;
  const untoldStreamIds: Set<string> = new Set();
  const guarded = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err: unknown) {
      logger?.warn?.('stream deletion: ' + what + ' notification failed', { error: String((err as Error)?.message ?? err) });
    }
  };
  return {
    event (event: NotifiedEvent, changeType: 'change' | 'delete'): void {
      if (event == null) return;
      if (changeType === 'change') leftAlive = true;
      guarded('series', () => emitSeriesChange(username, event, changeType));
      if (told < streamDeleteNotifyLimits.maxScopedEventSignals) {
        told++;
        guarded('event', () => emitScopedEventChange(username, event, changeType));
        return;
      }
      for (const streamId of event.streamIds ?? []) untoldStreamIds.add(streamId);
    },
    finish (): void {
      if (!leftAlive && untoldStreamIds.size === 0) return;
      const streamIds = [...new Set([...deletedStreamIds, ...untoldStreamIds])];
      guarded('bulk', () => emitBulkEventsChange(username, streamIds));
    }
  };
}

/** The series message events.delete / events.update send for a series event. */
function emitSeriesChange (username: string, event: NotifiedEvent, changeType: 'change' | 'delete'): void {
  if (typeof event.type !== 'string' || !event.type.startsWith('series:') || event.id == null) return;
  const subject = changeType === 'delete' ? SERIES_DELETE_EVENTID_USERNAME : SERIES_UPDATE_EVENTID_USERNAME;
  pubsub.series.emit(subject, { username, event: { id: event.id } });
}

export { createStreamDeleteNotifier, streamDeleteNotifyLimits };
export type { StreamDeleteNotifier };
