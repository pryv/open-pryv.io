/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: turning relationship reach off.
 *
 * Only the accepting side turns it off, with a `consent/scope-update-cmc`
 * carrying `features: { reach: false }` (alone or with a permission change):
 * its own consent grant loses the feature first, the reach children of that
 * grant are deleted, the accept records the new value, then the requesting
 * side is told (the same content). The requesting side applies the notice to
 * its own copy (the relationship access that delivered it) and to the
 * relationship record. A lost notice is healed at the next reach mint: the
 * accepting core refuses the stamp as `reach-off`, and the requesting side
 * then turns its copy off the same way. Never turned on again but by a new
 * accept of an offer that carries it.
 */

import { parseAccessRef } from 'business/src/accesses/refs.ts';
import * as C from './constants.ts';
import * as accessesUpdateHookMod from './accessesUpdateHook.ts';
import * as relationshipRecord from './relationshipRecord.ts';
import { isReachChildOf } from './reachChildren.ts';
import type { CmcAccessLike, CmcLogger, MallAccessesLike, MallEventsLike } from './_types.ts';

type ReachOffDeps = {
  mall: { accesses: MallAccessesLike; events?: Partial<MallEventsLike> | null };
  logger?: CmcLogger;
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
};

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a scope update's `features` is exactly `{ reach: false }`. */
function isReachOffOnly (features: unknown): boolean {
  if (!isPlainObject(features)) return false;
  const keys = Object.keys(features);
  return keys.length === 1 && keys[0] === 'reach' && features.reach === false;
}

/** The base id of an access id (`<base>:<serial>` or `<base>`). */
function baseOf (id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  try {
    return parseAccessRef(id).base;
  } catch (_e) {
    return null;
  }
}

/** The accepting side's consent grant of a relationship (it records the accept it was made by). */
function isAcceptingSideGrant (access: CmcAccessLike | null | undefined): boolean {
  const cmc = access?.clientData?.cmc as Record<string, unknown> | undefined;
  return cmc?.role === C.ROLE_COUNTERPARTY && typeof cmc.acceptEventId === 'string' &&
    !Object.prototype.hasOwnProperty.call(cmc, 'capabilityId');
}

/** The requesting side's relationship access (it records the invite's capability). */
function isRequestingSideCopy (access: CmcAccessLike | null | undefined): boolean {
  const cmc = access?.clientData?.cmc as Record<string, unknown> | undefined;
  return cmc?.role === C.ROLE_COUNTERPARTY && Object.prototype.hasOwnProperty.call(cmc, 'capabilityId');
}

/**
 * Set `clientData.cmc.features.reach` to false on a relationship access (a
 * no-op when it is not true). The update does not notify the peer: the caller
 * does, or the peer told us.
 */
async function setAccessReachOff (userId: string, access: CmcAccessLike, deps: ReachOffDeps): Promise<boolean> {
  const clientData = (access.clientData ?? {}) as Record<string, unknown>;
  const cmc = (clientData.cmc ?? {}) as Record<string, unknown>;
  const features = isPlainObject(cmc.features) ? cmc.features : {};
  if (features.reach !== true) return false;
  const id = baseOf(access.id);
  if (id == null) return false;
  await accessesUpdateHookMod.runWithSuppression(async () => {
    await deps.mall.accesses.update(userId, {
      id,
      update: { clientData: { ...clientData, cmc: { ...cmc, features: { ...features, reach: false } } } },
    });
  });
  return true;
}

/**
 * Delete every reach child the grant `grantId` created on this account
 * (`clientData.cmc.role === 'reach-child'`, `viaAccessId` the grant's base
 * id). Returns the ids that could not be deleted.
 */
async function deleteReachChildren (userId: string, grantId: string, accessList: CmcAccessLike[], deps: ReachOffDeps): Promise<string[]> {
  const grantBase = baseOf(grantId);
  if (grantBase == null) return [];
  const failed: string[] = [];
  for (const a of accessList) {
    if (!isReachChildOf(a, grantBase)) continue;
    const id = baseOf(a.id);
    if (id == null) continue;
    try {
      await deps.mall.accesses.delete(userId, { id });
    } catch (err: unknown) {
      if ((err as { id?: unknown })?.id === 'unknown-resource') continue;
      deps.logger?.warn?.('cmc/reachOff: a reach child could not be deleted', { userId, accessId: id, error: String((err as Error)?.message || err) });
      failed.push(id);
    }
  }
  return failed;
}

/** Record `reach: false` on the accept that made the grant (best-effort). */
async function recordAcceptReachOff (userId: string, grant: CmcAccessLike, deps: ReachOffDeps): Promise<void> {
  const acceptEventId = (grant.clientData?.cmc as Record<string, unknown> | undefined)?.acceptEventId;
  const events = deps.mall.events;
  if (typeof acceptEventId !== 'string' || events?.updateWithMerge == null) return;
  try {
    await events.updateWithMerge(userId, acceptEventId, (stored) => {
      const content = (stored.content as Record<string, unknown> | null | undefined) ?? {};
      if (stored.type !== C.ET_ACCEPT) return null;
      const features = isPlainObject(content.features) ? content.features : {};
      return { ...stored, content: { ...content, features: { ...features, reach: false } }, modified: Date.now() / 1000, modifiedBy: C.SYSTEM_ACCESS_ID };
    });
    try { deps.notifyEventChanged?.(userId, { id: acceptEventId }); } catch (_e) { /* best-effort */ }
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/reachOff: the accept could not record reach off', { userId, acceptEventId, error: String((err as Error)?.message || err) });
  }
}

/**
 * The accepting side turns reach off on its grant: the grant first (the stamp
 * check reads it at every create), then the children, then the accept's
 * record. Returns the children that could not be deleted (the caller fails
 * the trigger so it is retried). The children are those of the account's
 * accesses read after the switch: a create that loaded the grant before it
 * may have inserted one since `accessList` was read. When that read fails,
 * the children of `accessList` are deleted and `relistFailed` is set: such a
 * child may be missed, so the caller fails the trigger (it is retried).
 */
async function applyAcceptingSideReachOff (userId: string, grant: CmcAccessLike, accessList: CmcAccessLike[], deps: ReachOffDeps): Promise<{ childrenNotDeleted: string[]; relistFailed: boolean }> {
  await setAccessReachOff(userId, grant, deps);
  let current: CmcAccessLike[] = accessList;
  let relistFailed = false;
  try {
    const listed = await deps.mall.accesses.get(userId, {});
    if (Array.isArray(listed)) current = listed as CmcAccessLike[];
    else relistFailed = true;
  } catch (err: unknown) {
    relistFailed = true;
    deps.logger?.warn?.('cmc/reachOff: the accesses could not be read again; the list read before is used and the trigger fails', { userId, error: String((err as Error)?.message || err) });
  }
  const childrenNotDeleted = await deleteReachChildren(userId, String(grant.id), current, deps);
  await recordAcceptReachOff(userId, grant, deps);
  return { childrenNotDeleted, relistFailed };
}

/**
 * The requesting side turns its copy off (a notice of the accepting side, or
 * a `reach-off` refusal of a stamp): the relationship access and the
 * relationship record. Only for a requester-side relationship access.
 */
async function applyRequestingSideReachOff (userId: string, access: CmcAccessLike, deps: ReachOffDeps): Promise<boolean> {
  if (!isRequestingSideCopy(access)) return false;
  const changed = await setAccessReachOff(userId, access, deps);
  await relationshipRecord.recordReachOff({ userId, access, deps: { mall: deps.mall, logger: deps.logger, notifyEventChanged: deps.notifyEventChanged } });
  return changed;
}

export {
  isReachOffOnly,
  isAcceptingSideGrant,
  isRequestingSideCopy,
  setAccessReachOff,
  deleteReachChildren,
  applyAcceptingSideReachOff,
  applyRequestingSideReachOff,
};
export type { ReachOffDeps };
