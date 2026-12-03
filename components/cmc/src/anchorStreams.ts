/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { CmcLogger, MallStreamsLike } from './_types.ts';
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
const { sameIdentity }: typeof import('./counterpartyIdentity.ts') = require('./counterpartyIdentity.ts');
const { streamStampOf }: typeof import('./counterpartyConflict.ts') = require('./counterpartyConflict.ts');
type MallLike = { streams: MallStreamsLike };

type ProvisionResult = {
  ok: boolean;
  created: string[];
  failedStreamId?: string;
  failureMessage?: string;
  // The per-peer leaf exists and belongs to another counterparty (its
  // identity stamp), and the relationship is a new one: nothing more was
  // touched.
  conflict?: boolean;
  // The failure is on a per-peer leaf (its create, or the read of an
  // existing one).
  peerLeafFailed?: boolean;
  // With an enforcing owner: the per-peer leaf exists but could not be read
  // back, so whose it is was not established (retried, never a pass).
  unverified?: boolean;
};

type Identity = { username: string; host: string };

/**
 * The counterparty the per-peer leaves belong to, and what the conflict check
 * (counterpartyConflict.ts) decided: `enforce` (a new relationship: a leaf
 * stamped with another identity refuses it), `vouchedFor` (spellings of the
 * same account verified on the same endpoint: a leaf stamped with one of them
 * is restamped), `stamp` (`write`: an unstamped leaf is stamped; `keep`: left
 * as it is).
 */
type AnchorOwner = {
  counterparty: Identity;
  enforce: boolean;
  vouchedFor: Identity[];
  stamp: 'write' | 'keep';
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
  /** The counterparty the per-peer leaves are stamped with; absent: no stamp, no check. */
  owner?: AnchorOwner;
  logger?: CmcLogger;
}): Promise<ProvisionResult> {
  const { userId, scopeStreamId, peerSlug, mall, owner, logger } = params;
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

  // The collectors leaf (always provisioned) comes before the chat leaf: it is
  // the lock between two counterparties of one slug accepting at once, so the
  // loser stops before creating (and stamping) a chat leaf of its own.
  const anchors = withChat
    ? [chatsParent, collectorsParent, collectorStream, chatStream]
    : [chatsParent, collectorsParent, collectorStream];
  for (const sid of anchors) {
    const perPeer = sid === chatStream || sid === collectorStream;
    if (perPeer && owner != null) {
      const outcome = await ensurePeerLeaf(mall, userId, sid, parentOf(sid), owner, logger);
      if (outcome.conflict) {
        return { ok: false, created, failedStreamId: sid, failureMessage: 'held by another counterparty', conflict: true, peerLeafFailed: true };
      }
      if (outcome.failure != null) {
        return { ok: false, created, failedStreamId: sid, failureMessage: outcome.failure, peerLeafFailed: true, ...(outcome.unverified ? { unverified: true } : {}) };
      }
      created.push(sid);
      continue;
    }
    const failure = await ensureStream(mall, userId, sid, parentOf(sid), perPeer);
    if (failure != null) {
      return { ok: false, created, failedStreamId: sid, failureMessage: failure, ...(perPeer ? { peerLeafFailed: true } : {}) };
    }
    created.push(sid);
  }
  return { ok: true, created };
}

/** The stream's `clientData` with the owner's identity stamp, every other key kept. */
function stampedClientData (existing: unknown, counterparty: { username: string; host: string }): Record<string, unknown> {
  const base = (existing != null && typeof existing === 'object') ? existing as Record<string, unknown> : {};
  const cmc = (base.cmc != null && typeof base.cmc === 'object') ? base.cmc as Record<string, unknown> : {};
  return { ...base, cmc: { ...cmc, kind: 'channel', counterparty: { username: counterparty.username.toLowerCase(), host: counterparty.host } } };
}

/**
 * A per-peer leaf with its owner: created with the identity stamp; when it
 * exists already, its stamp decides (see AnchorOwner), then it is untrashed
 * as any per-peer leaf. A stamp update that fails is logged and does not
 * fail the provisioning.
 */
async function ensurePeerLeaf (mall: MallLike, userId: string, id: string, parentId: string, owner: AnchorOwner, logger?: CmcLogger): Promise<{ failure: string | null; conflict?: boolean; unverified?: boolean }> {
  try {
    await createUnderReservedParent({ mall }, userId, {
      id,
      name: id.split(':').pop() ?? id,
      parentId,
      clientData: stampedClientData(null, owner.counterparty),
    });
    return { failure: null };
  } catch (err) {
    if (!isAlreadyExists(err)) return { failure: String((err as Error)?.message || err) };
  }
  // No reader: a unit fake (a core's mall always has one); today's
  // behaviour, no check here.
  if (mall.streams.getOneWithNoChildren == null) return { failure: null };
  let stream: { trashed?: boolean; clientData?: unknown } | null;
  try {
    stream = await mall.streams.getOneWithNoChildren(userId, id) as { trashed?: boolean; clientData?: unknown } | null;
  } catch (err) {
    return { failure: String((err as Error)?.message || err), unverified: true };
  }
  // It exists (the create said so) but does not read back: whose it is is
  // unknown. A new relationship does not take it.
  if (stream == null) {
    return owner.enforce ? { failure: 'exists but could not be read', unverified: true } : { failure: null };
  }
  const stamp = streamStampOf(stream);
  let restamp = false;
  if (stamp == null) {
    restamp = owner.stamp === 'write';
  } else if (!sameIdentity(stamp, owner.counterparty)) {
    // Only a stamp naming a spelling that vouched for this account is taken
    // over; any other identity's refuses a new relationship.
    if (owner.vouchedFor.some((v) => sameIdentity(stamp, v))) restamp = true;
    else if (owner.enforce) return { failure: 'held by another counterparty', conflict: true };
  }
  const untrashFailure = await untrashStream(mall, userId, id);
  if (untrashFailure != null) return { failure: untrashFailure };
  if (restamp && mall.streams.update != null) {
    try {
      await mall.streams.update(userId, {
        id,
        clientData: stampedClientData(stream.clientData, owner.counterparty),
        modified: Date.now() / 1000,
        modifiedBy: C.SYSTEM_ACCESS_ID,
      });
    } catch (err) {
      logger?.warn?.('cmc/anchorStreams: the identity stamp of a per-peer stream could not be written', {
        userId, streamId: id, error: String((err as Error)?.message || err),
      });
    }
  }
  return { failure: null };
}

function isAlreadyExists (err: unknown): boolean {
  const e = err as { id?: string; code?: string; errorId?: string; message?: string } | undefined;
  const code = e?.id || e?.code || e?.errorId;
  return code === 'stream-already-exists' || code === 'item-already-exists' ||
    /already.*exist/i.test(String(e?.message || ''));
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
    if (isAlreadyExists(err)) {
      return untrash ? await untrashStream(mall, userId, id) : null;
    }
    return String((err as Error)?.message || err);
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
