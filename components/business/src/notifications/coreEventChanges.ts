/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Events the core writes from the business layer (the account fields, the
 * emails container): each such write tells the account's listeners, the way an
 * events API write does. The notification itself (the coarse signal, and the
 * scoped one built from the row as stored, or from the event as it was for a
 * deletion) belongs to the API layer, which installs it here when its account
 * methods are set up; a process without it (a tool, a business-only test)
 * writes without notifying.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** The fields a notification reads (a written event is read back by id). */
type ChangedEvent = { id?: string; streamIds?: string[]; type?: string; content?: unknown; clientData?: unknown };
type ChangeType = 'change' | 'delete';
type CoreEventChangeObserver = (userId: string, event: ChangedEvent, changeType: ChangeType) => void;
/** How many core event writes a piece of work made (see {@link countCoreEventWrites}). */
type CoreEventWriteTally = { writes: number };

let observer: CoreEventChangeObserver | null = null;
const tallies = new AsyncLocalStorage<CoreEventWriteTally>();

/** Install (or, with null, remove) the notifier. The last one installed wins. */
function setCoreEventChangeObserver (fn: CoreEventChangeObserver | null): void {
  observer = fn;
}

/**
 * Tell the account's listeners that one of its events was written (or, with
 * `delete`, deleted: `event` is then the event as it was). Called after the
 * write. Never throws: a failed notification never fails the write.
 */
function coreEventChanged (userId: string, event: ChangedEvent | null | undefined, changeType: ChangeType = 'change'): void {
  const tally = tallies.getStore();
  if (tally != null) tally.writes++;
  if (observer == null || typeof event?.id !== 'string' || event.id.length === 0) return;
  try {
    observer(userId, event, changeType);
  } catch {
    // best-effort
  }
}

/**
 * Run `work`, counting in `tally` the core event writes made in its flow
 * (each {@link coreEventChanged} call, the notifier installed or not). The
 * caller reads the tally once `work` ended, also when it failed: a method
 * sends its coarse signal only when something was written.
 */
async function countCoreEventWrites<T> (tally: CoreEventWriteTally, work: () => Promise<T>): Promise<T> {
  return await tallies.run(tally, work);
}

export { setCoreEventChangeObserver, coreEventChanged, countCoreEventWrites };
export type { CoreEventChangeObserver, ChangedEvent, CoreEventWriteTally };
