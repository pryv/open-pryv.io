/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, group accounts: the sweep, one entry point for every way a
 * membership ends.
 *
 * `sweepMembership(userId, membershipAccess, reason)` is called from:
 *   - the accesses.delete route (post-hook, `accesses.delete`),
 *   - `handleRevoke` when the group revokes the membership (`revoke`),
 *   - `handleIncomingRevoke` when the member leaves (`revoke`),
 *   - the delegation detach, for a membership a detached administrator
 *     approved (`detach`),
 *   - `replacedGrants`, for a membership replaced by a newer accept
 *     (`revoke`),
 *   - accesses.update of a membership whose permissions no longer cover a
 *     relationship's scope, and streams.delete of a team stream a membership
 *     covers (`narrowed`, those records only),
 *   - the periodic ledger pass, for a membership that expired (`expired`) or
 *     is gone (`vanished`).
 * The account-deletion teardown does not call it: `sweepErasedAccount`
 * below runs instead.
 * It writes the server-side `consent/member-revoke-cmc` on the group's scope
 * stream (naming the member and the records, for the group's audit) and
 * dispatches it through the injected dispatch, so the outcome, the status and
 * the retry of a failed sweep are the dispatch loop's as for any trigger.
 *
 * `sweepRelationship(userId, relationshipAccess)` runs when a PATIENT
 * relationship ends on the group side (the group revokes it, deletes it or
 * detaches it, a single-use link's losing accept is ended, a newer accept
 * replaces its grant): the relationship's records are swept
 * through the grant BEFORE the revoke is delivered and the grant endpoint is
 * lost, so children die even against a patient core that does not cascade.
 * No trigger is written for it (the relationship's own revoke is the
 * record); residuals are logged and bounded by the children's expiry.
 *
 * `relationshipEnded(userId, relationshipAccessId, endedAccess)` marks the
 * records of a relationship the PATIENT ended as absent: its grant is gone on
 * the patient core, which took the children with it. A record of a child
 * made through another (former) grant of that relationship stays `residual`
 * (`grant-replaced`), and so does a record without a grant key whose expiry
 * is ahead (`grant-unknown`).
 *
 * `runLedgerPass(userId)` is the periodic pass: memberships that expired
 * (`expired`) or no longer exist (`vanished`) are swept, live records past
 * their own expiry are marked absent, residuals of earlier sweeps are
 * re-swept through their grants (a bounded number per pass), settled
 * records past expiry are pruned.
 *
 * `sweepErasedAccount(userId, accesses)` runs inside the account-deletion
 * teardown, before the erasure: one ledger read, the children deleted
 * through the grants, nothing written.
 */

import * as C from './constants.ts';
import * as ledger from './memberLedger.ts';
import { revokeRecords, deleteChildThroughGrant } from './handleMemberRevoke.ts';
import { isAccountGoneError } from './accountWriteGuard.ts';
import { accessBaseId } from 'business/src/accesses/refs.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import type { CmcAccessLike, CmcLogger, MallLike, OutboundDeps } from './_types.ts';
import type { StoredLedgerRecord } from './memberLedger.ts';
import { createReachSweep } from './reachSweep.ts';

type Identity = { username: string; host: string };

type DispatchFn = (params: { userId: string; event: Record<string, unknown>; deps: unknown }) => Promise<{ status: string; reason?: string; detail?: unknown }>;

type SweepDeps = OutboundDeps & {
  mall: MallLike;
  dispatch: DispatchFn;
  // The dispatch deps the sweep trigger is dispatched with (mall, fetch,
  // logger, selfIdentityFor, ...); `enqueueRetries` is forced off for a sweep
  // written without a trigger.
  dispatchDeps: Record<string, unknown>;
  now?: () => number;
};

type SweepOutcome = {
  triggerEventId: string | null;
  status: string;
  reason?: string;
  records: number;
};

type SweepOptions = {
  // Only these records (the narrowed case). Default: every live or residual
  // record of the membership.
  recordFilter?: (record: StoredLedgerRecord) => boolean;
  // Write no trigger (the account is being erased); the sweep still runs.
  persist?: boolean;
  // Scopes gone whatever the membership still names (a team stream deleted):
  // recorded on the trigger, honoured by the narrowed re-check.
  uncovered?: string[];
  // Where the record is written (default: the membership's scope stream);
  // the nearest surviving stream when the scope itself is being deleted.
  streamId?: string;
};

function identityOf (access: CmcAccessLike | null | undefined): Identity {
  const cp = access?.clientData?.cmc?.counterparty;
  return { username: typeof cp?.username === 'string' ? cp.username : 'unknown', host: typeof cp?.host === 'string' ? cp.host : 'unknown' };
}

/** The stream the sweep record is written on: the membership's scope. */
function sweepStreamOf (access: CmcAccessLike | null | undefined): string {
  const cmc = access?.clientData?.cmc;
  if (typeof cmc?.scopeStreamId === 'string' && C.isUserCreatableStreamId(cmc.scopeStreamId)) return cmc.scopeStreamId;
  for (const p of access?.permissions ?? []) {
    const sid = (p as { streamId?: unknown })?.streamId;
    if (typeof sid === 'string' && C.isUserCreatableStreamId(sid)) return sid;
  }
  if (typeof cmc?.appCode === 'string' && cmc.appCode.length > 0) return C.NS_APPS + ':' + cmc.appCode;
  return C.NS_APPS;
}

function createMemberSweep (deps: SweepDeps) {
  const now = deps.now ?? (() => Date.now() / 1000);
  const ledgerDeps = { mall: deps.mall, logger: deps.logger, now };
  const revokeDeps = { mall: deps.mall, fetch: deps.fetch, timeoutMs: deps.timeoutMs, logger: deps.logger, now };

  async function sweepMembership (userId: string, membershipAccess: CmcAccessLike, reason: string, options: SweepOptions = {}): Promise<SweepOutcome> {
    // As stored: the ledger names the access by its base id, an update hook
    // hands over the API's `<base>:<serial>`.
    const membershipAccessId = accessBaseId(membershipAccess.id) ?? membershipAccess.id;
    let records = (await ledger.recordsOfMembership(ledgerDeps, userId, membershipAccessId))
      .filter((r) => r.state === 'live' || r.state === 'residual');
    if (options.recordFilter != null) records = records.filter(options.recordFilter);
    if (records.length === 0) {
      return { triggerEventId: null, status: 'skipped', reason: 'nothing-to-sweep', records: 0 };
    }
    const content: Record<string, unknown> = {
      member: identityOf(membershipAccess),
      membershipAccessId,
      reason: C.MEMBER_REVOKE_REASONS.includes(reason) ? reason : 'revoke',
      records: records.map((r) => ({
        relationshipAccessId: r.relationshipAccessId,
        counterparty: r.counterparty,
        childAccessId: r.childAccessId,
        expires: r.expires,
      })),
      status: 'pending',
      ...(Array.isArray(options.uncovered) && options.uncovered.length > 0 ? { uncovered: options.uncovered } : {}),
    };
    let event: Record<string, unknown> = { type: C.ET_MEMBER_REVOKE, streamIds: [options.streamId ?? sweepStreamOf(membershipAccess)], content };
    const persist = options.persist !== false;
    if (persist) {
      try {
        const created = await deps.mall.events.create(userId, { ...event, time: now() });
        event = { ...event, id: created?.id };
      } catch (err: unknown) {
        const fields = { userId, membershipAccessId, error: String((err as Error)?.message || err) };
        // Expected when the account was erased meanwhile (the guard logged it).
        if (isAccountGoneError(err)) deps.logger?.info?.('cmc/memberSweep: could not write the sweep record, the account is erased', fields);
        else deps.logger?.warn?.('cmc/memberSweep: could not write the sweep record; sweeping without one', fields);
      }
    }
    const dispatched = await deps.dispatch({
      userId,
      event,
      deps: { ...deps.dispatchDeps, ...(event.id == null ? { enqueueRetries: false } : {}) },
    });
    deps.logger?.info?.('cmc/memberSweep: membership swept', {
      userId, membershipAccessId, reason, records: records.length, status: dispatched.status, failure: dispatched.reason,
    });
    return { triggerEventId: typeof event.id === 'string' ? event.id : null, status: dispatched.status, reason: dispatched.reason, records: records.length };
  }

  async function sweepRelationship (userId: string, relationshipAccess: CmcAccessLike): Promise<{ records: number; residuals: number }> {
    const records = (await ledger.recordsOfRelationship(ledgerDeps, userId, relationshipAccess.id))
      .filter((r) => r.state === 'live' || r.state === 'residual');
    if (records.length === 0) return { records: 0, residuals: 0 };
    // The grant endpoint from the access as handed over (it may be deleted
    // from storage already, on the route's post-hook).
    const mall: MallLike = {
      ...deps.mall,
      accesses: {
        ...deps.mall.accesses,
        getOne: async (u: string, p: { id: string }) => (p.id === relationshipAccess.id ? relationshipAccess : (deps.mall.accesses.getOne != null ? await deps.mall.accesses.getOne(u, p) : null)),
      },
    };
    const r = await revokeRecords({ userId, records, deps: { ...revokeDeps, mall } });
    if (r.residuals.length > 0) {
      deps.logger?.warn?.('cmc/memberSweep: the relationship ended with residual member accesses on the patient core', {
        userId, relationshipAccessId: relationshipAccess.id, residuals: r.residuals.map((x) => x.childAccessId),
      });
    }
    return { records: records.length, residuals: r.residuals.length };
  }

  /**
   * `endedAccess` is the relationship access as it was before its deletion:
   * the grant endpoint on it says which grant the patient ended. A record of
   * a child made through ANOTHER grant of the relationship (a former one the
   * patient accepted before) is not covered by that end: it is left
   * `residual` / `grant-replaced`, bounded by its expiry. A record without a
   * key (written before it existed) is left `residual` / `grant-unknown`
   * while its expiry is ahead: the child may be another grant's. Without the
   * access (an older caller) every record is settled as before.
   */
  async function relationshipEnded (userId: string, relationshipAccessId: string, endedAccess?: CmcAccessLike | null): Promise<number> {
    const records = (await ledger.recordsOfRelationship(ledgerDeps, userId, relationshipAccessId))
      .filter((r) => r.state === 'live' || r.state === 'residual');
    const endpoint = peerEndpointOf(endedAccess, 'counterparty');
    const endedKey = typeof endpoint === 'string' && endpoint.length > 0 ? ledger.grantKeyOf(endpoint) : null;
    const t = now();
    for (const r of records) {
      try {
        if (endedKey != null && ledger.isOfOtherGrant(r, endedKey)) {
          if (r.state !== 'residual' || r.residualReason !== ledger.GRANT_REPLACED) {
            await ledger.setState(ledgerDeps, userId, r.eventId, 'residual', r.childAccessId, { residualReason: ledger.GRANT_REPLACED });
          }
          continue;
        }
        // A record without a key (written before the key existed), expiry
        // ahead: which grant made the child cannot be told (two grants could
        // serve the relationship then), so the end of this one is no proof.
        if (endedKey != null && typeof r.grantKey !== 'string' && typeof r.expires === 'number' && r.expires > t) {
          if (r.state !== 'residual' || r.residualReason !== ledger.GRANT_UNKNOWN) {
            await ledger.setState(ledgerDeps, userId, r.eventId, 'residual', r.childAccessId, { residualReason: ledger.GRANT_UNKNOWN });
          }
          continue;
        }
        await ledger.setState(ledgerDeps, userId, r.eventId, 'absent', r.childAccessId, { absentReason: 'relationship-ended-by-peer' });
      } catch (_e) { /* best-effort */ }
    }
    return records.length;
  }

  async function runLedgerPass (userId: string): Promise<{ swept: number; expired: number; residuals: number; pruned: number; records: number }> {
    const records = await ledger.listRecords(ledgerDeps, userId);
    const t = now();
    // Live and residual records seen (the idle back-off reads it).
    const open = records.filter((r) => r.state === 'live' || r.state === 'residual').length;
    let expired = 0;
    const byMembership = new Map<string, StoredLedgerRecord[]>();
    const residuals: StoredLedgerRecord[] = [];
    for (const r of records) {
      if (r.state === 'residual') {
        // A child of a former grant needs no call (nothing reaches it): left
        // to its expiry and the prune, out of the bounded batch, so it never
        // starves the residuals a retry can settle.
        if (typeof r.expires === 'number' && r.expires >= t && !ledger.isUnreachableResidual(r)) residuals.push(r);
        continue;
      }
      if (r.state !== 'live') continue;
      if (typeof r.expires === 'number' && r.expires < t) {
        try {
          if (await ledger.setState(ledgerDeps, userId, r.eventId, 'absent', r.childAccessId)) r.state = 'absent';
          expired += 1;
        } catch (_e) { /* best-effort */ }
        continue;
      }
      const list = byMembership.get(r.membershipAccessId) ?? [];
      list.push(r);
      byMembership.set(r.membershipAccessId, list);
    }
    let swept = 0;
    // Keys of memberships no longer seen gone by this pass (their records
    // settled, or the account's) leave the grace map.
    for (const key of goneSince.keys()) {
      if (key.startsWith(userId + ':') && !byMembership.has(key.slice(userId.length + 1))) goneSince.delete(key);
    }
    // Memberships read by this pass (the prune asks again for some).
    const memberships = new Map<string, CmcAccessLike | null>();
    const membershipOf = async (membershipAccessId: string): Promise<CmcAccessLike | null> => {
      if (memberships.has(membershipAccessId)) return memberships.get(membershipAccessId) ?? null;
      const found = deps.mall.accesses.getOne != null
        ? await deps.mall.accesses.getOne(userId, { id: membershipAccessId })
        : (await deps.mall.accesses.get(userId, {})).find((a) => a?.id === membershipAccessId) ?? null;
      memberships.set(membershipAccessId, found);
      return found;
    };
    for (const [membershipAccessId, list] of byMembership) {
      let membership: CmcAccessLike | null = null;
      try {
        membership = await membershipOf(membershipAccessId);
      } catch (_e) {
        continue;
      }
      const isExpired = membership != null && typeof membership.expires === 'number' && membership.expires < t;
      if (membership != null && !isExpired) { goneSince.delete(userId + ':' + membershipAccessId); continue; }
      // A membership first seen gone is left to the path that deleted it
      // (its own sweep may be in flight on another worker) and swept on a
      // later pass if its records are still live then.
      if (membership == null) {
        const key = userId + ':' + membershipAccessId;
        const since = goneSince.get(key);
        if (since == null) { goneSince.set(key, t); continue; }
        if (t - since < VANISHED_GRACE_S) continue;
        goneSince.delete(key);
      }
      const stub: CmcAccessLike = membership ?? {
        id: membershipAccessId,
        clientData: { cmc: { role: C.ROLE_MEMBER, counterparty: list[0].member, scopeStreamId: list[0].scopeStreamId } },
      };
      await sweepMembership(userId, stub, membership == null ? 'vanished' : 'expired');
      swept += 1;
    }
    // Residuals of earlier sweeps (a patient core that was down), re-swept
    // through their grants, a bounded number per pass; their state settles
    // on the record, the sweep record that reported them stays as written.
    let residualsSwept = 0;
    if (residuals.length > 0) {
      const batch = residuals.slice(0, RESIDUALS_PER_PASS);
      const r = await revokeRecords({ userId, records: batch, deps: revokeDeps });
      residualsSwept = r.outcome.filter((o) => o.result !== 'residual').length;
      if (residualsSwept > 0) {
        deps.logger?.info?.('cmc/memberSweep: residual member accesses settled by the periodic pass', { userId, settled: residualsSwept, left: r.residuals.length });
      }
    }
    // From the list read above (states this pass changed are on it). An
    // expired membership counts as gone: it can no longer ask.
    const pruned = await ledger.pruneExpired(ledgerDeps, userId, {
      records,
      isMembershipGone: async (membershipAccessId) => {
        const m = await membershipOf(membershipAccessId);
        return m == null || (typeof m.expires === 'number' && m.expires < t);
      },
    });
    return { swept, expired, residuals: residualsSwept, pruned, records: open };
  }

  /**
   * The group account is being erased: everything its memberships minted on
   * patient cores is deleted through the grants NOW, synchronously, from one
   * ledger read, with no record and no ledger write (the account's streams
   * are going), a bounded number of calls in flight at once
   * (`ERASURE_CONCURRENCY`), under a short timeout per call. `accesses` are the account's relationship accesses as read
   * before the erasure (the grant endpoints live on them).
   */
  async function sweepErasedAccount (userId: string, accesses: CmcAccessLike[]): Promise<{ records: number; residuals: number }> {
    const records = (await ledger.listRecords(ledgerDeps, userId)).filter((r) => r.state === 'live' || r.state === 'residual');
    if (records.length === 0) return { records: 0, residuals: 0 };
    const grants = new Map<string, string>();
    for (const a of accesses) {
      const ep = peerEndpointOf(a, 'counterparty');
      if (typeof a?.id === 'string' && typeof ep === 'string' && ep.length > 0) grants.set(a.id, ep);
    }
    const peerDeps: OutboundDeps = { fetch: deps.fetch, timeoutMs: Math.min(deps.timeoutMs ?? ERASURE_TIMEOUT_MS, ERASURE_TIMEOUT_MS), logger: deps.logger };
    // A bounded number of calls in flight: a large group must not open one
    // socket per record at once.
    const outcomes: string[] = new Array(records.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < records.length) {
        const i = next++;
        const r = records[i];
        const grant = grants.get(r.relationshipAccessId);
        if (grant == null) { outcomes[i] = 'absent'; continue; }
        const v = await deleteChildThroughGrant(grant, r.childAccessId, peerDeps);
        outcomes[i] = v.result;
      }
    };
    await Promise.all(Array.from({ length: Math.min(ERASURE_CONCURRENCY, records.length) }, () => worker()));
    const residuals = outcomes.filter((o) => o === 'residual').length;
    if (residuals > 0) {
      deps.logger?.warn?.('cmc/memberSweep: an erased group account leaves residual member accesses on patient cores (they expire on their own)', {
        userId, residuals, records: records.length,
      });
    }
    return { records: records.length, residuals };
  }

  // Relationship reach rides the same entry points (its own ledger,
  // reachSweep.ts): a failure there never stops the member sweep.
  const reach = createReachSweep({ mall: deps.mall, fetch: deps.fetch, timeoutMs: deps.timeoutMs, logger: deps.logger, now });
  async function quietly (label: string, userId: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/memberSweep: the reach sweep failed (' + label + ')', { userId, error: String((err as Error)?.message || err) });
    }
  }

  return {
    sweepMembership,
    async sweepRelationship (userId: string, relationshipAccess: CmcAccessLike) {
      await quietly('relationship', userId, () => reach.sweepRelationship(userId, relationshipAccess));
      return await sweepRelationship(userId, relationshipAccess);
    },
    async relationshipEnded (userId: string, relationshipAccessId: string, endedAccess?: CmcAccessLike | null) {
      await quietly('relationship ended', userId, () => reach.relationshipEnded(userId, relationshipAccessId));
      return await relationshipEnded(userId, relationshipAccessId, endedAccess);
    },
    async runLedgerPass (userId: string) {
      await quietly('pass', userId, () => reach.runPass(userId));
      return await runLedgerPass(userId);
    },
    async sweepErasedAccount (userId: string, accesses: CmcAccessLike[]) {
      await quietly('erasure', userId, () => reach.sweepErasedAccount(userId, accesses));
      return await sweepErasedAccount(userId, accesses);
    },
    /** The reach children of a principal that ended (`keepScope`: the scopes it still anchors). */
    sweepReachPrincipal (userId: string, principal: string, keepScope?: (scopeStreamId: string) => boolean): Promise<number> {
      return reach.sweepPrincipal(userId, principal, keepScope);
    },
  };
}

const RESIDUALS_PER_PASS = 50;
const ERASURE_TIMEOUT_MS = 5_000;
const ERASURE_CONCURRENCY = 16;
const VANISHED_GRACE_S = 30;
// Memberships seen gone by the periodic pass, `userId:membershipId` to the
// time first seen (this worker; the pass runs on one).
const goneSince = new Map<string, number>();

type MemberSweep = ReturnType<typeof createMemberSweep>;

export { createMemberSweep, sweepStreamOf };
export type { MemberSweep, SweepDeps, SweepOutcome, SweepOptions, CmcLogger };
