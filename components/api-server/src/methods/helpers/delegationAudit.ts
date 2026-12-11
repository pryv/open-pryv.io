/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * `bin/admin.js delegation audit-delegates`: the active delegation
 * relationships of this core's accounts (as controlled accounts), each with
 * the verdict on its delegate account (helpers/delegationVerify.ts): does the
 * account behind the delegate's name still hold the relationship?
 *
 * Report only by default. With `apply`: a confirmed delegate has the check
 * recorded and its account id written on an anchor that lacks it; a delegate
 * found gone has the relationship's credentials on the controlled account
 * retired (the anchor stays, stale, for its owner's detach); an undecided one
 * is left as it is. `offline`: no call to another core (a delegate there is
 * listed undecided).
 *
 * Rows carry account names, relationship ids, verdicts and reasons: never a
 * token nor an endpoint.
 */

import type { DelegationVerifier } from './delegationVerify.ts';
import type { MallLike, EventLike } from 'delegation/src/store.ts';
import * as delegation from 'delegation';

type AuditRow = {
  username: string;
  relId: string;
  delegate: string;
  /** Whether the anchor recorded the delegate's account id before this run. */
  hasId: boolean;
  verdict: 'ok' | 'gone' | 'unknown';
  reason: string;
  /** What `apply` did: retired, backfilled, verified, none. */
  action: string;
};

type AuditSummary = { accounts: number; relationships: number; ok: number; gone: number; unknown: number; retired: number; backfilled: number; failedAccounts: number };

async function auditDelegates (params: {
  mall: MallLike;
  /** username to user id, the accounts of this core to walk. */
  accounts: Record<string, string>;
  verifier: DelegationVerifier;
  apply?: boolean;
  offline?: boolean;
}): Promise<{ rows: AuditRow[]; failures: Array<{ username: string; error: string }>; summary: AuditSummary }> {
  const { mall, verifier } = params;
  const rows: AuditRow[] = [];
  const failures: Array<{ username: string; error: string }> = [];
  for (const [username, userId] of Object.entries(params.accounts)) {
    let stored: EventLike[];
    try {
      const read = await delegation.store.readAllStored('anchor', mall, userId, delegation.STATUS.ACTIVE);
      stored = read.events;
      if (read.truncated) failures.push({ username, error: 'too many delegation records: not all were checked' });
    } catch (err) {
      const id = (err as { id?: string } | null)?.id;
      if (id === 'unknown-referenced-resource' || id === 'unknown-resource') continue;
      // The error's name only: a storage message can quote more than wanted.
      failures.push({ username, error: 'read failed: ' + (err instanceof Error ? err.name : 'unknown') });
      continue;
    }
    for (const row of stored) {
      const content = (row.content ?? {}) as { relId?: string; delegate?: { username?: string; userId?: string } };
      const base = { username, relId: String(content.relId ?? ''), delegate: String(content.delegate?.username ?? ''), hasId: content.delegate?.userId != null };
      try {
        if (params.offline === true) {
          const where = await verifier.locate(base.delegate);
          if (where.found && !where.isSelf) {
            rows.push({ ...base, verdict: 'unknown', reason: 'offline', action: 'none' });
            continue;
          }
        }
        const opened = await delegation.store.openRecord(mall, userId, row);
        const outcome = await verifier.settleAnchor(userId, opened, { apply: params.apply === true });
        rows.push({ ...base, verdict: outcome.verdict.verdict, reason: outcome.verdict.reason, action: outcome.action });
      } catch (err) {
        rows.push({ ...base, verdict: 'unknown', reason: 'check-failed: ' + (err instanceof Error ? err.name : 'unknown'), action: 'none' });
      }
    }
  }
  const summary: AuditSummary = {
    accounts: Object.keys(params.accounts).length,
    relationships: rows.length,
    ok: rows.filter((r) => r.verdict === 'ok').length,
    gone: rows.filter((r) => r.verdict === 'gone').length,
    unknown: rows.filter((r) => r.verdict === 'unknown').length,
    retired: rows.filter((r) => r.action === 'retired').length,
    backfilled: rows.filter((r) => r.action === 'backfilled').length,
    failedAccounts: failures.length,
  };
  return { rows, failures, summary };
}

/** One report line. */
function rowLine (r: AuditRow): string {
  return [r.username, r.relId, 'delegate ' + r.delegate, r.hasId ? 'id' : 'no-id', r.verdict, r.reason, r.action].join('  ');
}

/** 0: no delegate gone, all decided; 3: a delegate gone; 4: none gone but some undecided or failed. */
function exitCodeOf (summary: AuditSummary): number {
  if (summary.gone > 0) return 3;
  if (summary.unknown > 0 || summary.failedAccounts > 0) return 4;
  return 0;
}

/** What the platform trail keeps of a run: counts only. */
function trailResultOf (summary: AuditSummary): Record<string, number> {
  return { ...summary };
}

export { auditDelegates, rowLine, exitCodeOf, trailResultOf };
export type { AuditRow, AuditSummary };
