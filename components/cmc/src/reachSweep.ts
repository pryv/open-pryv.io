/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach: what ends a reach child on the requesting
 * side. A child lives two hours at most; every sweep only shortens that. A
 * delete the accepting core did not take leaves the record `residual`, retried
 * by the periodic pass.
 *
 * - `sweepRelationship`: the relationship ends on this side (revoke, delete,
 *   detach, replaced grant): its children are deleted through the grant
 *   before the revoke is delivered.
 * - `relationshipEnded`: the accepting side ended it (its grant and the
 *   children made through it are gone there): the records become `absent`.
 * - `sweepPrincipal`: a principal ends (its access or grant deleted, it lost
 *   the feature or an anchor): its children are deleted through their grants
 *   (`keepScope`: the scopes it still anchors are kept).
 * - `runPass`: the child of an expired record is deleted through the grant
 *   (an expired access keeps its name on the accepting core, and the next
 *   mint for the same application and permissions uses that name): `deleted`,
 *   or `residual` retried for `EXPIRED_DELETE_RETRY_SECONDS` past its expiry,
 *   then `absent` (the mint deletes an expired namesake it meets); a record
 *   whose relationship is gone on this side becomes `absent`. Residuals are
 *   retried; the children of a principal that expired (not deleted) are
 *   deleted.
 * - `sweepErasedAccount`: the account is erased: every live child.
 */

import { accessBaseId } from 'business/src/accesses/refs.ts';
import * as ledger from './reachLedger.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import { deletePeerAccess } from './peerAccessDelete.ts';
import type { CmcAccessLike, CmcLogger, MallLike, OutboundDeps } from './_types.ts';

/** How long past its expiry the pass keeps retrying the delete of a child. */
const EXPIRED_DELETE_RETRY_SECONDS = 24 * 3600;

type ReachSweepDeps = {
  mall: MallLike;
  fetch: OutboundDeps['fetch'];
  timeoutMs?: number;
  logger?: CmcLogger;
  now?: () => number;
};

function createReachSweep (deps: ReachSweepDeps) {
  const now = deps.now ?? (() => Date.now() / 1000);
  const ledgerDeps = { mall: { events: deps.mall.events!, streams: deps.mall.streams }, logger: deps.logger, now };
  const peerDeps = (): OutboundDeps => ({ fetch: deps.fetch, logger: deps.logger, timeoutMs: deps.timeoutMs ?? 15_000 } as OutboundDeps);

  const open = (r: ledger.StoredReachRecord) => r.state === 'live' || r.state === 'residual';

  async function records (userId: string): Promise<ledger.StoredReachRecord[]> {
    if (deps.mall.events?.get == null) return [];
    try {
      return await ledger.listRecords(ledgerDeps, userId);
    } catch (_e) {
      return [];
    }
  }

  /** Delete one child through the grant `endpoint`; the record's state follows. */
  async function deleteChild (userId: string, r: ledger.StoredReachRecord, endpoint: string | null): Promise<boolean> {
    if (endpoint == null) {
      await ledger.setState(ledgerDeps, userId, r.eventId, r.childAccessId, 'residual');
      return false;
    }
    let gone = false;
    try {
      const del = await deletePeerAccess({ apiEndpoint: endpoint, accessId: r.childAccessId, deps: peerDeps });
      gone = del.ok || (del.reason === 'http-4xx' && del.status === 404);
    } catch (_e) { gone = false; }
    await ledger.setState(ledgerDeps, userId, r.eventId, r.childAccessId, gone ? 'deleted' : 'residual');
    return gone;
  }

  async function endpointsOf (userId: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const list = await deps.mall.accesses.get(userId, {});
    for (const a of Array.isArray(list) ? list : []) {
      const endpoint = peerEndpointOf(a, 'counterparty');
      const base = accessBaseId(a?.id) ?? a?.id;
      if (typeof endpoint === 'string' && typeof base === 'string') out.set(base, endpoint);
    }
    return out;
  }

  async function sweepRelationship (userId: string, relationshipAccess: CmcAccessLike): Promise<number> {
    const base = accessBaseId(relationshipAccess.id) ?? relationshipAccess.id;
    const mine = (await records(userId)).filter((r) => open(r) && r.relationshipAccessId === base);
    const endpoint = peerEndpointOf(relationshipAccess, 'counterparty');
    for (const r of mine) await deleteChild(userId, r, typeof endpoint === 'string' ? endpoint : null);
    return mine.length;
  }

  async function relationshipEnded (userId: string, relationshipAccessId: string): Promise<number> {
    const base = accessBaseId(relationshipAccessId) ?? relationshipAccessId;
    const mine = (await records(userId)).filter((r) => open(r) && r.relationshipAccessId === base);
    for (const r of mine) await ledger.setState(ledgerDeps, userId, r.eventId, r.childAccessId, 'absent');
    return mine.length;
  }

  async function sweepPrincipal (userId: string, principal: string, keepScope?: (scopeStreamId: string) => boolean): Promise<number> {
    const mine = (await records(userId)).filter((r) => open(r) && r.principal === principal && !(keepScope?.(r.scopeStreamId) ?? false));
    if (mine.length === 0) return 0;
    const endpoints = await endpointsOf(userId);
    for (const r of mine) await deleteChild(userId, r, endpoints.get(r.relationshipAccessId) ?? null);
    deps.logger?.info?.('cmc/reachSweep: principal swept', { userId, principal, records: mine.length });
    return mine.length;
  }

  async function runPass (userId: string): Promise<{ expired: number; retried: number; principalsExpired: number }> {
    const all = (await records(userId)).filter(open);
    const t = now();
    let expired = 0;
    let retried = 0;
    let principalsExpired = 0;
    const pending = all.filter((r) => r.expires <= t || r.state === 'residual' || r.principal !== 'personal');
    const list = pending.length > 0 ? await deps.mall.accesses.get(userId, {}) : [];
    const endpoints = new Map<string, string>();
    // The principals that expired (not deleted: a deletion sweeps on its own).
    const expiredPrincipals = new Set<string>();
    for (const a of Array.isArray(list) ? list : []) {
      const base = accessBaseId(a?.id) ?? a?.id;
      if (typeof base !== 'string') continue;
      const endpoint = peerEndpointOf(a, 'counterparty');
      if (typeof endpoint === 'string') endpoints.set(base, endpoint);
      const expires = (a as { expires?: unknown }).expires;
      if (typeof expires === 'number' && expires <= t) expiredPrincipals.add('access:' + base).add('grant:' + base);
    }
    for (const r of all) {
      if (r.expires <= t) {
        // The expired child is deleted, not only forgotten: it holds the name
        // the next mint of this record uses.
        const endpoint = endpoints.get(r.relationshipAccessId);
        const givenUp = r.state === 'residual' && t - r.expires >= EXPIRED_DELETE_RETRY_SECONDS;
        if (endpoint == null || givenUp) {
          await ledger.setState(ledgerDeps, userId, r.eventId, r.childAccessId, 'absent');
        } else {
          await deleteChild(userId, r, endpoint);
        }
        expired++;
      } else if (r.state === 'residual') {
        await deleteChild(userId, r, endpoints.get(r.relationshipAccessId) ?? null);
        retried++;
      } else if (expiredPrincipals.has(r.principal)) {
        await deleteChild(userId, r, endpoints.get(r.relationshipAccessId) ?? null);
        principalsExpired++;
      }
    }
    return { expired, retried, principalsExpired };
  }

  async function sweepErasedAccount (userId: string, accesses: CmcAccessLike[]): Promise<number> {
    const mine = (await records(userId)).filter((r) => r.state === 'live' && r.expires > now());
    const endpoints = new Map<string, string>();
    for (const a of accesses ?? []) {
      const endpoint = peerEndpointOf(a, 'counterparty');
      const base = accessBaseId(a?.id) ?? a?.id;
      if (typeof endpoint === 'string' && typeof base === 'string') endpoints.set(base, endpoint);
    }
    for (const r of mine) {
      const endpoint = endpoints.get(r.relationshipAccessId);
      if (endpoint == null) continue;
      try { await deletePeerAccess({ apiEndpoint: endpoint, accessId: r.childAccessId, deps: peerDeps }); } catch (_e) { /* bounded by its expiry */ }
    }
    return mine.length;
  }

  return { sweepRelationship, relationshipEnded, sweepPrincipal, runPass, sweepErasedAccount };
}

type ReachSweep = ReturnType<typeof createReachSweep>;

export { createReachSweep, EXPIRED_DELETE_RETRY_SECONDS };
export type { ReachSweep, ReachSweepDeps };
