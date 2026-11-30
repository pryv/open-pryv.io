/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { MallStreamsLike } from './_types.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — anchor-stream provisioning helper.
 *
 * At acceptance time, BOTH sides need four anchor streams under the
 * app scope:
 *
 *   :_cmc:apps:<app>:[<path>:]chats              (parent)
 *   :_cmc:apps:<app>:[<path>:]chats:<peer-slug>
 *   :_cmc:apps:<app>:[<path>:]collectors         (parent)
 *   :_cmc:apps:<app>:[<path>:]collectors:<peer-slug>
 *
 * Plugin auto-creates these so chat + system flows can start
 * immediately. Idempotent — stream-already-exists is treated as
 * success (this re-runs cleanly on a re-delivery or retry).
 *
 * A relationship whose resolved `features.chat` is false gets no
 * `chats:<peer-slug>` leaf (`chat: false`): the per-peer leaf exists iff the
 * relationship has chat. The `chats` parent is still created: it carries no
 * permission, and keeps a subscription or a query on it valid for an app
 * whose relationships are all chat-less. The collectors pair is always
 * created (scope requests ride it, whatever `systemMessaging` says).
 */

const C = require('./constants.ts');
const { createUnderReservedParent }: typeof import('./reservedParents.ts') = require('./reservedParents.ts');
type MallLike = { streams: MallStreamsLike };

type ProvisionResult = {
  ok: boolean;
  created: string[];
  failedStreamId?: string;
  failureMessage?: string;
};

/**
 * Create the anchor streams for a (user, scope, counterparty) tuple: four,
 * or three when `chat` is false (no per-peer chat leaf).
 *
 * scopeStreamId: e.g. `:_cmc:apps:my-app:campaign-2026`
 * peerSlug: e.g. `alice--pryv-me`
 *
 * Returns the created stream-ids on success (including those that
 * already existed — treated as success). Failure stops at the first
 * non-idempotent error and returns the offending stream-id.
 */
async function provisionAnchorStreams (params: {
  userId: string;
  scopeStreamId: string;
  peerSlug: string;
  mall: MallLike;
  /** The relationship has chat (resolved `features.chat`); default true. */
  chat?: boolean;
}): Promise<ProvisionResult> {
  const { userId, scopeStreamId, peerSlug, mall } = params;
  const withChat = params.chat !== false;
  const chatsParent = C.chatsParentUnder(scopeStreamId);
  const collectorsParent = C.collectorsParentUnder(scopeStreamId);
  const chatStream = C.chatStreamUnder(scopeStreamId, peerSlug);
  const collectorStream = C.collectorStreamUnder(scopeStreamId, peerSlug);

  // Walk up the scope ancestry under :_cmc:apps and ensure each intermediate
  // exists. The accepter typically writes the trigger on the bare app
  // parent (e.g. `:_cmc:apps:my-app`) — they don't have the requester's
  // per-request sub-paths (e.g. `:_cmc:apps:my-app:study-1`) yet. Without
  // this walk, the very first anchor stream-create would fail on
  // "unknown parent" because we'd jump straight to e.g.
  // `:_cmc:apps:my-app:study-1:chats` whose parent is missing.
  const created: string[] = [];
  const ancestors = scopeAncestors(scopeStreamId);
  for (const sid of ancestors) {
    const failure = await ensureStream(mall, userId, sid, parentOf(sid));
    if (failure != null) {
      return { ok: false, created, failedStreamId: sid, failureMessage: failure };
    }
  }

  const anchors = withChat
    ? [chatsParent, collectorsParent, chatStream, collectorStream]
    : [chatsParent, collectorsParent, collectorStream];
  for (const sid of anchors) {
    const perPeer = sid === chatStream || sid === collectorStream;
    const failure = await ensureStream(mall, userId, sid, parentOf(sid), perPeer);
    if (failure != null) {
      return { ok: false, created, failedStreamId: sid, failureMessage: failure };
    }
    created.push(sid);
  }
  return { ok: true, created };
}

/**
 * For a scopeStreamId like `:_cmc:apps:my-app:study-1:cohort-2`, return
 * `[':_cmc:apps:my-app', ':_cmc:apps:my-app:study-1', ':_cmc:apps:my-app:study-1:cohort-2']`.
 * Returns the ordered list of intermediates UNDER `:_cmc:apps`, so callers
 * can ensure each parent exists before attempting the leaf anchor streams.
 * The reserved root + apps parent are auto-created by the lazy-provision
 * code-path elsewhere; we only walk under that.
 */
function scopeAncestors (scopeStreamId: string): string[] {
  const prefix = C.NS_APPS + ':';
  if (!scopeStreamId.startsWith(prefix)) return [];
  const remainder = scopeStreamId.substring(prefix.length); // e.g. 'my-app:study-1:cohort-2'
  const parts = remainder.split(':');
  const out: string[] = [];
  let acc = C.NS_APPS;
  for (const p of parts) {
    acc = acc + ':' + p;
    out.push(acc);
  }
  return out;
}

async function ensureStream (mall: MallLike, userId: string, id: string, parentId: string, untrash = false): Promise<string | null> {
  try {
    // The first scope ancestor's parent is `:_cmc:apps`: when it is missing,
    // the reserved tree is recreated and the create tried once more.
    await createUnderReservedParent({ mall }, userId, {
      id,
      name: id.split(':').pop() ?? id,
      parentId,
    });
    return null;
  } catch (err) {
    const e = err as { id?: string; code?: string; errorId?: string; message?: string } | undefined;
    const code = e?.id || e?.code || e?.errorId;
    if (code === 'stream-already-exists' || code === 'item-already-exists' ||
        /already.*exist/i.test(String(e?.message || ''))) {
      return untrash ? await untrashStream(mall, userId, id) : null;
    }
    return String(e?.message || err);
  }
}

/**
 * The owner may trash a per-peer chat / collector stream once its
 * relationship has ended (the first `streams.delete` call). Established
 * again with the same peer under the same scope, the relationship takes it
 * back: writes to a trashed stream are refused.
 */
async function untrashStream (mall: MallLike, userId: string, id: string): Promise<string | null> {
  if (mall.streams.getOneWithNoChildren == null || mall.streams.update == null) return null;
  try {
    const stream = await mall.streams.getOneWithNoChildren(userId, id) as { trashed?: boolean } | null;
    if (stream?.trashed !== true) return null;
    await mall.streams.update(userId, { id, trashed: false, modified: Date.now() / 1000, modifiedBy: C.SYSTEM_ACCESS_ID });
    return null;
  } catch (err) {
    return String((err as Error)?.message || err);
  }
}

function parentOf (streamId: string): string {
  const idx = streamId.lastIndexOf(':');
  if (idx <= 0) return streamId;
  return streamId.substring(0, idx);
}

export {
  provisionAnchorStreams,
  scopeAncestors,
};
