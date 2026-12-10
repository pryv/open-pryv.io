/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared secrets: status transitions written to the store, and the scrub of
 * expired items.
 *
 * Expiry is decided when an item is read (a retrieval, a status read). An
 * item nobody reads again would keep its payload after its time ran out, so
 * the core's background loop also scrubs them: every pending item past its
 * expiry leaves `pending` exactly as a retrieval of it would (status
 * `discarded`, info `expired`, secret and signature value dropped).
 */

import * as C from './constants.ts';
import { applyTransition, isPending } from './item.ts';
import type { ItemContent } from './item.ts';
import { isExpired } from './key.ts';

const SCRUB_PAGE_SIZE = 100;
// At most 10 000 pending items read per account and pass; the rest at the next pass.
const SCRUB_MAX_PAGES = 100;

type ItemEvent = {
  id: string;
  type?: string;
  streamIds?: string[];
  time?: number;
  duration?: number | null;
  content?: unknown;
  trashed?: boolean;
};

type ItemsMall = {
  streams: {
    get (userId: string, params: Record<string, unknown>): Promise<Array<{ id: string; children?: Array<{ id: string }> }>>;
  };
  events: {
    get (userId: string, params: Record<string, unknown>): Promise<ItemEvent[]>;
    getOne (userId: string, eventId: string): Promise<ItemEvent | null>;
    update (userId: string, event: Record<string, unknown>, transaction?: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  };
};

/**
 * Move an item out of `pending`, returning false if someone else got there
 * first.
 *
 * The decision is made by the database, not by this process: the update is a
 * compare-and-set on "still untrashed", so of N concurrent writers exactly one
 * writes and the rest are told they lost. It goes through the mall so the
 * event's integrity is recomputed with the new content, and skips versioning
 * so no history row keeps the payload.
 *
 * `modifiedBy` is the platform's reserved access id: a retrieval carries no
 * access (the key is the only credential) and a scrub is the server's own.
 */
async function transitionItem (params: {
  mall: ItemsMall;
  userId: string;
  eventId: string;
  status: string;
  info?: string;
  now: number;
  modifiedBy: string;
}): Promise<boolean> {
  const { mall, userId, eventId, status, info, now, modifiedBy } = params;
  const fresh = await mall.events.getOne(userId, eventId);
  if (fresh == null || !isPending(fresh.content as ItemContent)) return false;
  const next = applyTransition(fresh.content as ItemContent, { status, info, now });
  const written = await mall.events.update(userId, Object.assign({}, fresh, {
    content: next,
    trashed: true,
    modified: now,
    modifiedBy
  }), undefined, { onlyIfNotTrashed: true, skipVersioning: true });
  return written != null;
}

/** Whether a stored event is a shared-secret item in the namespace (type alone is not identity). */
function isNamespaceItem (event: ItemEvent): boolean {
  return event?.type === C.EVENT_TYPE && (event.streamIds ?? []).some((id) => C.isSharedSecretStreamId(id));
}

/**
 * Scrub the expired pending items of one account: at most `limit` of them,
 * each as a retrieval of it would. Returns how many were scrubbed.
 */
async function scrubExpiredItems (params: {
  mall: ItemsMall;
  userId: string;
  now: number;
  limit: number;
  modifiedBy: string;
  // Told of each item scrubbed, once it is written (its listeners are notified there).
  onScrubbed?: (eventId: string) => void;
}): Promise<{ scrubbed: number }> {
  const { mall, userId, now, limit, modifiedBy, onScrubbed } = params;
  // The namespace's streams (a store query does not expand children): the
  // root and one substream per creating access. None: nothing to scrub.
  const roots = await mall.streams.get(userId, { id: C.NS, childrenDepth: 1, includeTrashed: true });
  const streamIds = (roots ?? []).flatMap((s) => [s.id, ...(s.children ?? []).map((child) => child.id)])
    .filter((id) => C.isSharedSecretStreamId(id));
  if (streamIds.length === 0) return { scrubbed: 0 };
  // Pending items are the untrashed ones (every transition trashes), read
  // oldest first (the first to expire) in pages. A scrubbed item leaves the
  // untrashed set, so the next page starts that many items earlier.
  let scrubbed = 0;
  let skip = 0;
  for (let page = 0; page < SCRUB_MAX_PAGES && scrubbed < limit; page++) {
    const items = await mall.events.get(userId, {
      streams: [{ any: streamIds }],
      types: [C.EVENT_TYPE],
      state: 'default',
      toTime: now,
      sortAscending: true,
      skip,
      limit: SCRUB_PAGE_SIZE
    });
    const list = Array.isArray(items) ? items : [];
    let scrubbedHere = 0;
    for (const item of list) {
      if (scrubbed >= limit) break;
      if (!isNamespaceItem(item) || !isPending(item.content as ItemContent)) continue;
      if (!isExpired({ time: item.time ?? 0, duration: item.duration }, now)) continue;
      const done = await transitionItem({ mall, userId, eventId: item.id, status: C.STATUS_DISCARDED, info: C.INFO_EXPIRED, now, modifiedBy });
      if (done) {
        scrubbed++; scrubbedHere++;
        try { onScrubbed?.(item.id); } catch (_e) { /* notify is best-effort */ }
      }
    }
    if (list.length < SCRUB_PAGE_SIZE) break;
    skip += list.length - scrubbedHere;
  }
  return { scrubbed };
}

export { transitionItem, scrubExpiredItems };
export type { ItemsMall, ItemEvent };
