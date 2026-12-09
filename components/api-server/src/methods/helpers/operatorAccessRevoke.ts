/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import timestamp from 'unix-timestamp';
import { fromCallback } from 'utils';
import { getStorageLayer } from 'storage';
import { getPlatform } from 'platform';
import { markAccessDeletedInIndex, coerceAccessRow } from 'platform/src/accessIndex.ts';
import { parseAccessRef } from 'business/src/accesses/refs.ts';
import { isPlatformAccess } from 'business/src/accesses/managedStorePolicy.ts';
import { isPluginOwnedMarker } from 'delegation';
import { RELATIONSHIP_ROLES } from 'cmc/src/constants.ts';
import { accessChainIds } from './accessDeletion.ts';
import { deleteAccessChainRecorded } from './accessWriteAudit.ts';

/**
 * One access of one account revoked by the operator, from a core's shell
 * (`bin/admin.js accesses revoke`), without the owner's token: deleted the
 * way `accesses.delete` deletes it (accessDeletion.ts: the accesses it
 * created go with it, its webhooks, the cache bust, the alias release, the
 * breach-scope index row marked deleted), recorded in the account's audit
 * trail (`accesses.deleted`, source `operator-cli`, cause `operator-revoked`).
 *
 * Refused, nothing written, for what `accesses.delete` itself would not
 * finish the same way from here:
 * - a personal access: a sign-in session, ended by signing out (or by a
 *   password change); its deletion leaves no record in the account's trail;
 * - a platform access (managed store): out of reach of the account's own
 *   accesses; its root goes with `managed-storage root delete`;
 * - an access the account-delegation plugin owns, in the chain: the route
 *   refuses it too;
 * - a consent (CMC) relationship access, in the chain: the route tells the
 *   counterparty after the deletion, which this tool cannot do.
 */

type NodeCallback = (err: Error | null, result?: unknown) => void;

export type RevokeAccount = { id: string; username: string };

/** The fields of an access row read here (the row is handed on whole). */
export type AccessRow = {
  id: string;
  type?: string;
  name?: string;
  token?: string;
  created?: number;
  lastUsed?: number | null;
  expires?: number | null;
  deleted?: number | null;
  createdBy?: string;
  clientData?: Record<string, unknown> | null;
};

export type RevokeRefusal =
  | { refused: 'unknown-access'; accessId: string }
  | { refused: 'already-deleted'; accessId: string; deleted: number | null }
  | { refused: 'personal'; access: AccessRow }
  | { refused: 'platform'; access: AccessRow }
  | { refused: 'delegation'; access: AccessRow; holder: AccessRow }
  | { refused: 'consent'; access: AccessRow; holder: AccessRow }
  | { refused: 'used-since'; access: AccessRow; since: number; usedAfter: AccessRow[] };

export type RevokePlan = { refused: null; access: AccessRow; cascade: AccessRow[] };

const FIND_OPTIONS = { projection: { calls: 0 } };

/** A consent (CMC) relationship access: the peer is told when the route deletes one. */
function isConsentRelationship (access: AccessRow): boolean {
  const cmc = access.clientData?.cmc as { role?: unknown } | undefined;
  return typeof cmc?.role === 'string' && RELATIONSHIP_ROLES.includes(cmc.role);
}

/**
 * What `revokeAccess` would delete for `accessIdRef` of `account`, read
 * only: the access and the accesses that would go with it (as
 * `accessChainIds` computes them for `deleteAccessChain`), or why it is
 * refused. `unusedSince` (seconds): refused when the access, or one that
 * would go with it, was used after it (an access never used passes).
 */
export async function planRevoke (account: RevokeAccount, accessIdRef: string, unusedSince: number | null): Promise<RevokePlan | RevokeRefusal> {
  let accessId: string;
  try {
    accessId = parseAccessRef(accessIdRef).base;
  } catch {
    return { refused: 'unknown-access', accessId: accessIdRef };
  }
  const storageLayer = await getStorageLayer();
  const all = (await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(account, {}, FIND_OPTIONS, cb)) ?? []) as AccessRow[];
  const access = all.find((a) => a.id === accessId);
  if (access == null) {
    const deletions = (await fromCallback((cb: NodeCallback) => storageLayer.accesses.findDeletions(account, 0, FIND_OPTIONS, cb)) ?? []) as Array<AccessRow | null>;
    const deleted = deletions.find((a) => a?.id === accessId);
    if (deleted != null) return { refused: 'already-deleted', accessId, deleted: deleted.deleted ?? null };
    return { refused: 'unknown-access', accessId };
  }
  if (access.type === 'personal') return { refused: 'personal', access };
  if (isPlatformAccess(access as never)) return { refused: 'platform', access };
  const byId = new Map(all.map((a) => [a.id, a]));
  const cascade = (await accessChainIds(account, accessId))
    .filter((id) => id !== accessId)
    .map((id) => byId.get(id))
    .filter((a): a is AccessRow => a != null);
  const chain = [access].concat(cascade);
  const delegated = chain.find((a) => isPluginOwnedMarker(a as never));
  if (delegated != null) return { refused: 'delegation', access, holder: delegated };
  const consent = chain.find(isConsentRelationship);
  if (consent != null) return { refused: 'consent', access, holder: consent };
  if (unusedSince != null) {
    const usedAfter = chain.filter((a) => typeof a.lastUsed === 'number' && a.lastUsed > unusedSince);
    if (usedAfter.length > 0) return { refused: 'used-since', access, since: unusedSince, usedAfter };
  }
  return { refused: null, access, cascade };
}

export type RevokeOutcome = {
  /** False: the access was deleted meanwhile (nothing done here). */
  deleted: boolean;
  /** The accesses deleted with it. */
  related: string[];
  /** The breach-scope index rows that could not be marked deleted (the deletion itself is done). */
  indexFailures: Array<{ id: string; error: string }>;
};

/**
 * Delete `access` (a plan's) as `accesses.delete` does, the accesses it
 * created with it, recorded in the account's audit trail; then mark every
 * deleted access in the breach-scope index (the chain does it without
 * reporting a failure: done again here so that one is reported).
 */
export async function revokeAccess (account: RevokeAccount, access: AccessRow): Promise<RevokeOutcome> {
  const outcome = await deleteAccessChainRecorded(account, { id: access.id },
    { source: 'operator-cli', cause: 'operator-revoked' });
  if (!outcome.deleted || outcome.accessToDelete == null) return { deleted: false, related: [], indexFailures: [] };
  const indexFailures: Array<{ id: string; error: string }> = [];
  const rows = [outcome.accessToDelete].concat(outcome.relatedAccessesToDelete);
  const now = timestamp.now();
  let platform: Awaited<ReturnType<typeof getPlatform>> | null = null;
  try {
    platform = await getPlatform();
  } catch (err) {
    for (const row of rows) indexFailures.push({ id: row.id, error: String((err as Error)?.message ?? err) });
  }
  if (platform != null) {
    for (const row of rows) {
      const indexRow = coerceAccessRow(row);
      if (indexRow == null) continue;
      try {
        await markAccessDeletedInIndex(platform, account.username, indexRow, now);
      } catch (err) {
        indexFailures.push({ id: row.id, error: String((err as Error)?.message ?? err) });
      }
    }
  }
  return { deleted: true, related: outcome.relatedDeletions.map((r) => r.id), indexFailures };
}
