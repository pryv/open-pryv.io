/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach, accepting side: the reach children a
 * consent grant created on this account, and the two checks around the
 * create of a new one (the access-create hooks call them).
 *
 * - Before the insert (`beforeReachCreate`): the grant's expired reach
 *   children are deleted (an expired access keeps its name, and the
 *   requesting core mints the same name again), at most
 *   `EXPIRED_CHILDREN_PER_CREATE`, best effort; the live ones are counted
 *   against `cmc:reach:maxLivePerGrant`: at the cap the create is refused
 *   `too-many`.
 * - After the insert (`afterReachCreate`): the grant is read again from
 *   storage. This core's switch off, the grant gone or reach off on it: the
 *   new child is deleted and the create refused (`disabled` / `reach-off`).
 *   Reach off writes the grant before it lists the children to delete, so a
 *   create that loaded the grant before the switch and inserted after that
 *   list is caught here. Else the live children are counted again, the new
 *   one included: above the cap, the new child is deleted and refused
 *   `too-many`. Creates that all passed the first count may all go (each is
 *   answered 429 and retried); the count never stays above the cap,
 *   whatever the order of the inserts and the checks: the last kept child
 *   to be inserted saw every kept child at its check.
 *
 * The new child's delete failing is logged at `error` and the create is
 * still refused (its token never leaves); the child ends at its expiry.
 */

import { parseAccessRef } from 'business/src/accesses/refs.ts';
import * as C from './constants.ts';
import { hasReach } from './features.ts';
import type { CmcAccessLike, CmcLogger, MallAccessesLike } from './_types.ts';

/** Expired reach children of a grant deleted at most per create. */
const EXPIRED_CHILDREN_PER_CREATE = 50;

type ReachChildrenDeps = {
  mall: { accesses: MallAccessesLike };
  logger?: CmcLogger;
  now?: () => number;
};

type ReachCreateRefusalReason = 'too-many' | 'reach-off' | 'disabled';
type ReachCreateVerdict = { ok: true } | { ok: false; reason: ReachCreateRefusalReason };

/** The base id of an access id (`<base>:<serial>` or `<base>`). */
function baseOf (id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  try {
    return parseAccessRef(id).base;
  } catch (_e) {
    return null;
  }
}

/** Whether `access` is a reach child the grant of base id `grantBase` created. */
function isReachChildOf (access: CmcAccessLike | null | undefined, grantBase: string): boolean {
  const cmc = access?.clientData?.cmc as Record<string, unknown> | undefined;
  return cmc?.role === C.ROLE_REACH_CHILD && baseOf(cmc.viaAccessId) === grantBase;
}

function nowOf (deps: ReachChildrenDeps): number {
  return (deps.now ?? (() => Date.now() / 1000))();
}

function isExpired (access: CmcAccessLike, now: number): boolean {
  const expires = (access as { expires?: unknown }).expires;
  return typeof expires === 'number' && expires <= now;
}

async function childrenOf (userId: string, grantBase: string, deps: ReachChildrenDeps): Promise<CmcAccessLike[]> {
  const all = await deps.mall.accesses.get(userId, {});
  return (Array.isArray(all) ? all : []).filter((a) => isReachChildOf(a, grantBase));
}

async function deleteQuietly (userId: string, id: string, deps: ReachChildrenDeps): Promise<boolean> {
  try {
    await deps.mall.accesses.delete(userId, { id });
    return true;
  } catch (err: unknown) {
    if ((err as { id?: unknown })?.id === 'unknown-resource') return true;
    deps.logger?.warn?.('cmc/reachChildren: a reach child could not be deleted', { userId, accessId: id, error: String((err as Error)?.message || err) });
    return false;
  }
}

/**
 * Before a reach child is inserted through the grant `grantId`: its expired
 * reach children deleted, its live ones counted against `maxLive`.
 */
async function beforeReachCreate (userId: string, grantId: string, maxLive: number, deps: ReachChildrenDeps): Promise<ReachCreateVerdict> {
  const grantBase = baseOf(grantId);
  if (grantBase == null) return { ok: true };
  const now = nowOf(deps);
  const children = await childrenOf(userId, grantBase, deps);
  let tried = 0;
  for (const a of children) {
    if (tried >= EXPIRED_CHILDREN_PER_CREATE) break;
    const id = baseOf(a.id);
    if (id == null || !isExpired(a, now)) continue;
    tried++;
    await deleteQuietly(userId, id, deps);
  }
  const live = children.filter((a) => !isExpired(a, now)).length;
  return live >= maxLive ? { ok: false, reason: 'too-many' } : { ok: true };
}

/** The grant as stored now (null when it is gone). */
async function readGrant (userId: string, grantBase: string, deps: ReachChildrenDeps): Promise<CmcAccessLike | null> {
  let grant: CmcAccessLike | null | undefined;
  if (deps.mall.accesses.getOne != null) {
    grant = await deps.mall.accesses.getOne(userId, { id: grantBase });
  } else {
    const all = await deps.mall.accesses.get(userId, {});
    grant = (Array.isArray(all) ? all : []).find((a) => baseOf(a?.id) === grantBase);
  }
  if (grant == null || (grant as { deleted?: unknown }).deleted != null) return null;
  return grant;
}

/**
 * After a reach child was inserted: the grant read again (reach off since:
 * refused), then the live children counted again, the new one included
 * (above the cap: refused).
 * A refusal deletes the new child.
 */
async function afterReachCreate (userId: string, created: CmcAccessLike, settings: { enabled: boolean; maxLivePerGrant: number }, deps: ReachChildrenDeps): Promise<ReachCreateVerdict> {
  const createdBase = baseOf(created.id);
  const grantBase = baseOf((created.clientData?.cmc as Record<string, unknown> | undefined)?.viaAccessId);
  let verdict: ReachCreateVerdict = { ok: true };
  if (!settings.enabled) {
    verdict = { ok: false, reason: 'disabled' };
  } else if (grantBase == null || createdBase == null) {
    verdict = { ok: false, reason: 'reach-off' };
  } else {
    const grant = await readGrant(userId, grantBase, deps);
    if (grant == null || !hasReach(grant.clientData?.cmc?.features)) {
      verdict = { ok: false, reason: 'reach-off' };
    } else {
      // No ranking: the new child counts itself with every other live child
      // it sees, and goes when they are more than the cap.
      const now = nowOf(deps);
      const others = (await childrenOf(userId, grantBase, deps))
        .filter((a) => !isExpired(a, now) && baseOf(a.id) !== createdBase).length;
      if (others + 1 > settings.maxLivePerGrant) verdict = { ok: false, reason: 'too-many' };
    }
  }
  if (!verdict.ok && createdBase != null) {
    const gone = await deleteQuietly(userId, createdBase, deps);
    if (!gone) {
      deps.logger?.error?.('cmc/reachChildren: a refused reach child could not be deleted; it ends at its expiry', { userId, accessId: createdBase, reason: verdict.reason });
    }
  }
  return verdict;
}

export { beforeReachCreate, afterReachCreate, isReachChildOf, EXPIRED_CHILDREN_PER_CREATE };
export type { ReachCreateVerdict, ReachCreateRefusalReason, ReachChildrenDeps };
