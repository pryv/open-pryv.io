/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the reserved parents of an account (`:_cmc:`, `:_cmc:inbox`,
 * `:_cmc:apps`, `:_cmc:_internal` and its children, see provisioning.ts),
 * ensured cheaply and recreated when found missing.
 *
 * `ensureReservedParentsOnce` is the cheap path: a per-process memo of the
 * accounts whose tree is known to exist, and on a memo miss one existence
 * probe on `:_cmc:`. The memo is never re-checked, so a reserved parent
 * removed after it was set (or a single one missing under a present `:_cmc:`)
 * stays missing for this process. Every create under a reserved parent
 * therefore goes through `createUnderReservedParent`: when the store refuses it
 * because that parent is absent (`unknown-referenced-resource`,
 * `data.parentId`), the account's memo entry is dropped, the reserved tree is
 * provisioned again (idempotent) and the create is tried once more. No loop,
 * and no read in the normal case. Where an event names a reserved stream
 * (events.create / update / get) and the stream is not found, the caller uses
 * `reservedStreamRecovery` the same way: recreate once, look it up again.
 */

import * as C from './constants.ts';
import * as provisioning from './provisioning.ts';
import type { MallStreamsLike } from './_types.ts';

type ReservedParentsLogger = {
  debug?: (msg: string, ...rest: unknown[]) => void;
  warn?: (msg: string, ...rest: unknown[]) => void;
};

type ReservedParentsDeps = {
  mall: { streams: MallStreamsLike };
  logger?: ReservedParentsLogger;
  /**
   * When given, the reserved tree is recreated only while this answers true:
   * never for an account that is gone or being erased (its streams are
   * missing because the erasure removed them).
   */
  accountActive?: (userId: string) => Promise<boolean>;
};

// Per-process memo of users whose reserved tree is known to exist.
// Bounded: cleared wholesale when it grows past the cap (a cleared memo
// costs one existence probe per user, never correctness).
const ensuredUsers = new Set<string>();
const ENSURED_USERS_MAX = 10_000;

function markEnsured (userId: string): void {
  if (ensuredUsers.size >= ENSURED_USERS_MAX) ensuredUsers.clear();
  ensuredUsers.add(userId);
}

/** Test seam: the memo is process-wide state. */
function _resetEnsuredUsersMemo (): void {
  ensuredUsers.clear();
}

/** Test seam: whether the account is in the memo. */
function _isEnsured (userId: string): boolean {
  return ensuredUsers.has(userId);
}

/** True for one of the reserved parents the plugin provisions (any `:local:` alias). */
function isReservedTreeStreamId (streamId: unknown): boolean {
  const id = C.canonicalLocalStreamId(streamId);
  return typeof id === 'string' && C.RESERVED_PARENT_STREAM_IDS.includes(id);
}

/**
 * The reserved parent a create was refused for because it does not exist, or
 * null for any other error.
 */
function missingReservedParent (err: unknown): string | null {
  const e = err as { id?: unknown; data?: { parentId?: unknown } | null } | null | undefined;
  if (e?.id !== 'unknown-referenced-resource') return null;
  const parentId = e.data?.parentId;
  if (!isReservedTreeStreamId(parentId)) return null;
  return C.canonicalLocalStreamId(parentId) as string;
}

/**
 * Ensure the reserved tree exists for `userId`, cheaply.
 *
 * Order: memo hit, done. Memo miss: one existence probe on `:_cmc:` (when the
 * mall view exposes one), provision only if absent. Marks the memo in every
 * non-throwing outcome.
 */
async function ensureReservedParentsOnce (deps: ReservedParentsDeps, userId: string): Promise<void> {
  if (ensuredUsers.has(userId)) return;

  const probe = deps.mall.streams.getOneWithNoChildren;
  if (typeof probe === 'function') {
    try {
      const existing = await probe.call(deps.mall.streams, userId, C.NS, 'local');
      if (existing != null) {
        markEnsured(userId);
        return;
      }
    } catch (err: unknown) {
      // Probe failure is not fatal: fall through to the idempotent
      // provisioning path rather than skipping it.
      deps.logger?.debug?.('cmc/ensureReservedParents: existence probe failed, provisioning anyway', {
        userId,
        error: String((err as Error)?.message || err),
      });
    }
  }

  await provisioning.provisionUserStreams({
    mall: deps.mall,
    userId,
    logger: deps.logger,
  });
  markEnsured(userId);
}

/**
 * Provision the reserved tree again, skipping the memo and the `:_cmc:` probe
 * (a missing child under a present `:_cmc:` would pass the probe). Called when
 * a reserved parent was found missing. Returns the ids it had to create.
 */
async function recreateReservedParents (deps: ReservedParentsDeps, userId: string): Promise<string[]> {
  if (deps.accountActive != null && !(await deps.accountActive(userId))) {
    throw new Error('the account is gone or being erased: reserved parent streams not recreated');
  }
  ensuredUsers.delete(userId);
  const created = await provisioning.provisionUserStreams({
    mall: deps.mall,
    userId,
    logger: deps.logger,
  });
  markEnsured(userId);
  if (created.length > 0) {
    deps.logger?.warn?.('cmc: reserved parent streams were missing, recreated', { userId, created });
  }
  return created;
}

/**
 * For a request that names streams (an event's `streamIds`, an events query):
 * returns a check to call with an id the request did not find. When that id is
 * a reserved parent, the reserved tree is recreated (memo entry dropped) and
 * the check answers true: the caller looks the stream up again, then refuses
 * only if it is still absent. At most one recreation per returned check, so
 * per request: no loop, and nothing is read or written while every stream is
 * found. A failed recreation is logged and answers false (the caller refuses
 * as before). The caller decides the store: only local-store ids qualify.
 */
function reservedStreamRecovery (deps: ReservedParentsDeps, userId: string): (streamId: unknown) => Promise<boolean> {
  let tried = false;
  return async function recoverReservedStream (streamId: unknown): Promise<boolean> {
    if (tried || !isReservedTreeStreamId(streamId)) return false;
    tried = true;
    try {
      await recreateReservedParents(deps, userId);
      return true;
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc: could not recreate the reserved parent streams', {
        userId,
        error: String((err as Error)?.message || err),
      });
      return false;
    }
  };
}

/**
 * `mall.streams.create`, recreating the reserved tree and trying once more when
 * the create is refused because its reserved parent is missing. Any other
 * error, a failed recreation (the original refusal is thrown) or a second
 * refusal reaches the caller as before.
 */
async function createUnderReservedParent (
  deps: ReservedParentsDeps,
  userId: string,
  payload: Parameters<MallStreamsLike['create']>[1]
): Promise<unknown> {
  try {
    return await deps.mall.streams.create(userId, payload);
  } catch (err: unknown) {
    if (missingReservedParent(err) == null) throw err;
    try {
      await recreateReservedParents(deps, userId);
    } catch (recreateErr: unknown) {
      deps.logger?.warn?.('cmc: could not recreate the reserved parent streams', {
        userId,
        error: String((recreateErr as Error)?.message || recreateErr),
      });
      throw err;
    }
    return await deps.mall.streams.create(userId, payload);
  }
}

export {
  ensureReservedParentsOnce,
  recreateReservedParents,
  createUnderReservedParent,
  reservedStreamRecovery,
  missingReservedParent,
  isReservedTreeStreamId,
  _resetEnsuredUsersMemo,
  _isEnsured,
};
export type { ReservedParentsDeps };
