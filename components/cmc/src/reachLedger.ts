/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach: the requesting side's ledger of reach
 * children. One record per (principal, relationship access, permission set),
 * of type `cmc-internal/reach-cmc` in the hidden stream
 * `:_cmc:_internal:members`, at the event id `cmcrh_` + 32 hex of SHA-256 of
 * the three (not an id a client can create; a create on a taken id fails, so
 * two workers converge on one record). Never a token, never the
 * counterparty's identity (the relationship access id names it for the
 * owner). Separate from the member ledger on purpose: a member sweep never
 * reads a reach record, and the reverse.
 *
 * A record is updated in place (a deleted event keeps its id on the storage
 * engine, so records are never deleted, only set `absent` / `deleted` /
 * `residual`).
 */

import { createHash } from 'node:crypto';
import * as C from './constants.ts';
import * as provisioning from './provisioning.ts';
import { ensureLedgerStream } from './memberLedger.ts';
import type { CmcLogger, MallEventsLike, MallStreamsLike, MallStoredEventLike } from './_types.ts';

type ReachLedgerState = 'live' | 'deleted' | 'absent' | 'residual';

type ReachLedgerRecord = {
  principal: string;
  relationshipAccessId: string;
  scopeStreamId: string;
  permissionDigest: string;
  childAccessId: string;
  childName: string;
  expires: number;
  grantKey: string;
  viaAccessId: string | null;
  state: ReachLedgerState;
  stateChangedAt: number;
  actor: { name: string; clientId?: string };
  // What the accepting core stored at the mint (the readable stream entries
  // of the child as its create answered them) and the grant's bound read for
  // that mint (`storedDigestOf`); reuse compares with these. Absent on a
  // record written by an earlier release.
  storedDigest?: string;
  boundDigest?: string;
};

type StoredReachRecord = ReachLedgerRecord & { eventId: string };
type ReachLedgerDeps = { mall: { events: MallEventsLike; streams?: MallStreamsLike }; logger?: CmcLogger; now?: () => number };

const RECORD_ID_PREFIX = C.REACH_LEDGER_ID_PREFIX;

function nowSeconds (deps: ReachLedgerDeps): number {
  return (deps.now ?? (() => Date.now() / 1000))();
}

/** The digest of a permission set: canonical stream ids and levels, sorted. */
function permissionDigestOf (permissions: Array<{ streamId: string; level: string }>): string {
  const canonical = permissions
    .map((p) => (C.canonicalLocalStreamId(p.streamId) as string) + '|' + p.level)
    .sort();
  return createHash('sha256').update(canonical.join('\n')).digest('hex');
}

/**
 * The digest of the readable stream entries of a permission list (a level
 * other than `none`, on a stream id; feature entries and `none` carve-outs
 * aside). With `withNone`, the `none` entries count too (the grant's bound).
 */
function storedDigestOf (permissions: Array<{ streamId?: unknown; level?: unknown }> | null | undefined, withNone = false): string {
  const entries = (permissions ?? [])
    .filter((p) => typeof p?.streamId === 'string' && typeof p.level === 'string' && (withNone || p.level !== 'none'))
    .map((p) => ({ streamId: p.streamId as string, level: p.level as string }));
  return permissionDigestOf(entries);
}

/** The record's event id for (principal, relationship access, permission digest). */
function recordIdOf (principal: string, relationshipAccessId: string, permissionDigest: string): string {
  return RECORD_ID_PREFIX + createHash('sha256').update(principal + '\n' + relationshipAccessId + '\n' + permissionDigest).digest('hex').slice(0, 32);
}

function recordOf (event: Record<string, unknown> | null | undefined): StoredReachRecord | null {
  if (event == null || event.type !== C.ET_REACH_LEDGER || event.deleted != null || typeof event.id !== 'string') return null;
  if (!Array.isArray(event.streamIds) || !event.streamIds.includes(C.NS_INTERNAL_MEMBERS)) return null;
  const c = event.content as ReachLedgerRecord | null | undefined;
  if (c == null || typeof c.principal !== 'string' || typeof c.childAccessId !== 'string') return null;
  return { ...c, eventId: event.id };
}

async function readRecord (deps: ReachLedgerDeps, userId: string, eventId: string): Promise<StoredReachRecord | null> {
  if (deps.mall.events.getOne == null) return null;
  return recordOf(await deps.mall.events.getOne(userId, eventId));
}

/** Create the record at its id: `created`, or `taken` (another worker wrote it first). */
async function createRecord (deps: ReachLedgerDeps, userId: string, eventId: string, record: ReachLedgerRecord): Promise<'created' | 'taken'> {
  await ensureLedgerStream({ mall: deps.mall, logger: deps.logger }, userId);
  try {
    await deps.mall.events.create(userId, {
      id: eventId,
      streamIds: [C.NS_INTERNAL_MEMBERS],
      type: C.ET_REACH_LEDGER,
      time: nowSeconds(deps),
      content: record,
      createdBy: C.SYSTEM_ACCESS_ID,
      modifiedBy: C.SYSTEM_ACCESS_ID,
    });
    return 'created';
  } catch (err: unknown) {
    if (provisioning.isAlreadyExistsError(err)) return 'taken';
    throw err;
  }
}

/**
 * Replace the record's content when it still names `expectedChildId` (the
 * child the caller read): true when written, false when another worker
 * changed it meanwhile.
 */
async function replaceRecord (deps: ReachLedgerDeps, userId: string, eventId: string, expectedChildId: string, record: ReachLedgerRecord): Promise<boolean> {
  let written = false;
  await deps.mall.events.updateWithMerge(userId, eventId, (stored: MallStoredEventLike) => {
    const content = stored.content as ReachLedgerRecord | null | undefined;
    if (stored.type !== C.ET_REACH_LEDGER || content?.childAccessId !== expectedChildId) return null;
    written = true;
    return { ...stored, content: { ...record }, modified: nowSeconds(deps), modifiedBy: C.SYSTEM_ACCESS_ID };
  });
  return written;
}

/** Set a record's state when it still names `expectedChildId`. */
async function setState (deps: ReachLedgerDeps, userId: string, eventId: string, expectedChildId: string, state: ReachLedgerState): Promise<boolean> {
  let written = false;
  try {
    await deps.mall.events.updateWithMerge(userId, eventId, (stored: MallStoredEventLike) => {
      const content = stored.content as ReachLedgerRecord | null | undefined;
      if (stored.type !== C.ET_REACH_LEDGER || content?.childAccessId !== expectedChildId) return null;
      written = true;
      return { ...stored, content: { ...content, state, stateChangedAt: nowSeconds(deps) }, modified: nowSeconds(deps), modifiedBy: C.SYSTEM_ACCESS_ID };
    });
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/reachLedger: a record state could not be set', { userId, eventId, error: String((err as Error)?.message || err) });
  }
  return written;
}

/** Every reach record of the account. */
async function listRecords (deps: ReachLedgerDeps, userId: string): Promise<StoredReachRecord[]> {
  const events = await deps.mall.events.get(userId, { streams: [{ any: [C.NS_INTERNAL_MEMBERS] }], types: [C.ET_REACH_LEDGER], limit: 100_000 });
  const out: StoredReachRecord[] = [];
  for (const e of events ?? []) {
    const r = recordOf(e);
    if (r != null) out.push(r);
  }
  return out;
}

export {
  RECORD_ID_PREFIX,
  permissionDigestOf,
  storedDigestOf,
  recordIdOf,
  readRecord,
  createRecord,
  replaceRecord,
  setState,
  listRecords,
};
export type { ReachLedgerRecord, StoredReachRecord, ReachLedgerState, ReachLedgerDeps };
