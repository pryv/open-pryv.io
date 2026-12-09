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
import { readerWith } from 'business/src/platformConfig/index.ts';
import type { KvStore } from 'business/src/platformConfig/index.ts';
import { accessChainIds } from './accessDeletion.ts';
import { deleteAccessChainRecorded } from './accessWriteAudit.ts';
import type { AccessRecordStatus } from './accessWriteAudit.ts';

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
 *
 * `lastUsed`, which `--unused-since` reads, is written by the API methods
 * only while `accessTracking.isActive` (updateAccessUsageStats.ts): the
 * high-frequency series (HFS worker) and the image previews never write it.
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
  serial?: number | null;
  clientData?: Record<string, unknown> | null;
};

export type RevokeRefusal =
  | { refused: 'unknown-access'; accessId: string }
  | { refused: 'already-deleted'; accessId: string; deleted: number | null }
  | { refused: 'stale-serial'; access: AccessRow; given: number; current: number | null }
  | { refused: 'personal'; access: AccessRow }
  | { refused: 'platform'; access: AccessRow }
  | { refused: 'delegation'; access: AccessRow; holder: AccessRow }
  | { refused: 'consent'; access: AccessRow; holder: AccessRow }
  // `usedAfter`: used after `since`; `createdAfter`: never used, but created
  // after `since` (or at an unknown time): not unused for the whole span.
  | { refused: 'used-since'; access: AccessRow; since: number; usedAfter: AccessRow[]; createdAfter: AccessRow[] };

export type RevokePlan = { refused: null; access: AccessRow; cascade: AccessRow[] };

const FIND_OPTIONS = { projection: { calls: 0 } };

/**
 * Whether the API methods of this platform record the use of an access
 * (`lastUsed`): `accessTracking.isActive` as a core reads it, the platform
 * store's value where it holds one (`readerWith`), else this core's files.
 * Not true: an access's `lastUsed` proves nothing.
 */
export async function accessUseRecorded (config: Parameters<typeof readerWith>[0], db: KvStore): Promise<boolean> {
  return (await readerWith(config, db)).get('accessTracking:isActive') === true;
}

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
 * would go with it, was used after it, or was never used and created after
 * it (the caller checks first that use is recorded, `accessUseRecorded`).
 * A composite id `<id>:<serial>` must name the current version, as for the
 * route.
 */
export async function planRevoke (account: RevokeAccount, accessIdRef: string, unusedSince: number | null): Promise<RevokePlan | RevokeRefusal> {
  let accessId: string;
  let serial: number | null;
  try {
    ({ base: accessId, serial } = parseAccessRef(accessIdRef) as { base: string; serial: number | null });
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
  const current = access.serial ?? null;
  if (serial != null && serial !== current) return { refused: 'stale-serial', access, given: serial, current };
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
    const createdAfter = chain.filter((a) => typeof a.lastUsed !== 'number' && !(typeof a.created === 'number' && a.created <= unusedSince));
    if (usedAfter.length + createdAfter.length > 0) return { refused: 'used-since', access, since: unusedSince, usedAfter, createdAfter };
  }
  return { refused: null, access, cascade };
}

export type RevokeOutcome = {
  /**
   * `deleted`: done. `unfinished`: the access is deleted, a later step of the
   * deletion failed (`error`). `not-deleted`: failed, the access is still
   * live (`error`). `unknown`: failed, and whether it is deleted could not
   * be read (`error`). `gone`: deleted meanwhile, nothing done here.
   */
  status: 'deleted' | 'unfinished' | 'not-deleted' | 'unknown' | 'gone';
  error: string | null;
  /** The accesses deleted with it. */
  related: string[];
  /** Deleted, though not in the plan (created, or come into the chain, after it was read). */
  unplanned: string[];
  /** The record in the account's audit trail (null: none was due). */
  record: AccessRecordStatus | null;
  /** The breach-scope index rows that could not be marked deleted (the deletion itself is done). */
  indexFailures: Array<{ id: string; error: string }>;
};

const errorText = (err: unknown): string => String((err as Error)?.message ?? err);

/**
 * Delete the plan's access as `accesses.delete` does, the accesses it
 * created with it, recorded in the account's audit trail; then mark every
 * deleted access in the breach-scope index (the chain does it without
 * reporting a failure: done again here so that one is reported). Never
 * throws: a failure is in the outcome, with whether the access is deleted
 * (read again then), and a deletion that did not finish still gets its
 * index pass.
 */
export async function revokeAccess (account: RevokeAccount, plan: RevokePlan): Promise<RevokeOutcome> {
  const { access } = plan;
  const planned = [access].concat(plan.cascade);
  const plannedIds = new Set(planned.map((a) => a.id));
  const gone: string[] = [];
  let record: AccessRecordStatus | null = null;
  let rows: AccessRow[];
  let error: string | null = null;
  try {
    const outcome = await deleteAccessChainRecorded(account, { id: access.id, onDeleted: (ids) => { gone.push(...ids); } },
      { source: 'operator-cli', cause: 'operator-revoked' }, (status) => { record = status; });
    if (!outcome.deleted || outcome.accessToDelete == null) {
      return { status: 'gone', error: null, related: [], unplanned: [], record, indexFailures: [] };
    }
    rows = [outcome.accessToDelete as AccessRow].concat(outcome.relatedAccessesToDelete as AccessRow[]);
  } catch (err) {
    error = errorText(err);
    // What is deleted: what the chain said it deleted, and what of the plan is no longer live.
    let live: Set<string>;
    try {
      const storageLayer = await getStorageLayer();
      const all = (await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(account, {}, FIND_OPTIONS, cb)) ?? []) as AccessRow[];
      live = new Set(all.map((a) => a.id));
    } catch (readErr) {
      return { status: 'unknown', error: error + '; reading the accesses again failed: ' + errorText(readErr), related: [], unplanned: [], record, indexFailures: [] };
    }
    if (live.has(access.id)) return { status: 'not-deleted', error, related: [], unplanned: [], record, indexFailures: [] };
    const deletedIds = [...new Set(gone.concat(planned.filter((a) => !live.has(a.id)).map((a) => a.id)))];
    if (!deletedIds.includes(access.id)) deletedIds.unshift(access.id);
    const byId = new Map(planned.map((a) => [a.id, a]));
    rows = deletedIds.map((id) => byId.get(id) ?? { id });
  }
  const related = rows.slice(1).map((r) => r.id).filter((id) => id !== access.id);
  const indexFailures: Array<{ id: string; error: string }> = [];
  const now = timestamp.now();
  let platform: Awaited<ReturnType<typeof getPlatform>> | null = null;
  try {
    platform = await getPlatform();
  } catch (err) {
    for (const row of rows) indexFailures.push({ id: row.id, error: errorText(err) });
  }
  if (platform != null) {
    for (const row of rows) {
      const indexRow = coerceAccessRow(row);
      if (indexRow == null) continue;
      try {
        await markAccessDeletedInIndex(platform, account.username, indexRow, now);
      } catch (err) {
        indexFailures.push({ id: row.id, error: errorText(err) });
      }
    }
  }
  return {
    status: error == null ? 'deleted' : 'unfinished',
    error,
    related,
    unplanned: related.filter((id) => !plannedIds.has(id)),
    record,
    indexFailures
  };
}
