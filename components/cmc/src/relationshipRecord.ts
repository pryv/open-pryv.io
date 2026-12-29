/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the relationship record (`consent/relationship-cmc`).
 *
 * The requester side keeps one event per accepted relationship, on the scope
 * stream the invite was published on: who accepted (`counterparty`), through
 * which invite, with which features, and whether the relationship is `live`
 * or `ended` (and when, and by whom). For an open-link invite it is the
 * roster of who joined, which nothing else records in a form an app (or a
 * member of a group, through its membership's read on the stream) can list.
 * A membership accept on the member's account is recorded the same way, with
 * `membership: true` and the group as counterparty.
 *
 * One record per (scope, counterparty), reused: its event id is derived from
 * them (`recordIdOf`), so a lookup is a read by id. A re-accept (or a
 * re-pairing to another grant of the same account) updates it in place and
 * marks it `live` again; a teardown (own revoke, revoke received,
 * `accesses.delete`) marks it `ended`. The id is not one a client can create
 * (events.create takes cuid-shaped ids only) and a create on a taken id
 * fails. A record the owner deleted keeps its id (a deletion record): the
 * next accept writes at the id with the suffix `_1` (then `_2`, `_3`); a
 * lookup reads every id and takes the first holding a record that is not
 * deleted (a deletion record removed past its retention frees a lower id).
 *
 * Ordering: `acceptedAt` is read after the relationship access was minted or
 * healed, `endedAt` after it was deleted; an end older than the latest accept
 * is not applied (a newer accept revived the relationship). Both are this
 * core's clock.
 *
 * Content: identities and state only. No endpoint, no token, no access id.
 * Every write is best-effort: a failure is logged at warn (a create that lost
 * the id race twice is only reported in the outcome,
 * `cmc-relationship-record-contended`) and never fails the accept or the
 * revoke that caused it.
 */

import { createHash } from 'node:crypto';
import * as C from './constants.ts';
import * as provisioning from './provisioning.ts';
import * as relationshipKey from './relationshipKey.ts';
import { slugifyHost } from './slug.ts';
import { sameIdentity } from './counterpartyIdentity.ts';
import type { CmcAccessLike, CmcLogger, MallEventsLike, MallStoredEventLike } from './_types.ts';

type Identity = { username: string; host: string };
type RelationshipMode = 'single-use' | 'open-link';
type EndedBy = 'self' | 'counterparty' | 'unknown';

type RelationshipContent = {
  counterparty: Identity;
  scopeStreamId: string;
  appCode: string;
  inviteEventId: string | null;
  mode: RelationshipMode | null;
  membership: boolean;
  // `reach`: absent on a record written before the feature, read false.
  features: { chat: boolean; systemMessaging: boolean; reach?: boolean };
  // The invite asked a delegable grant (`accessType: 'app'`); absent on a
  // record written before, the invite then tells.
  delegable?: boolean;
  state: 'live' | 'ended';
  acceptedAt: number;
  endedAt?: number;
  endedBy?: EndedBy;
};

type StoredRecord = { eventId: string; content: RelationshipContent };

type RecordDeps = {
  mall: { events?: Partial<MallEventsLike> | null };
  logger?: CmcLogger;
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
  now?: () => number;
};

type RecordOutcome =
  | { ok: true; eventId: string; written: 'created' | 'updated' }
  | { ok: true; eventId?: string; skipped: string }
  | { ok: false; reason: string };

const ID_PREFIX = C.RELATIONSHIP_RECORD_ID_PREFIX;
// A record the owner deleted keeps its id: the next ids tried.
const MAX_SUFFIX = 3;

function nowSeconds (deps: RecordDeps): number {
  return (deps.now ?? (() => Date.now() / 1000))();
}

/**
 * The event id of the record of (scope, counterparty), `n` its suffix (0: the
 * id itself). Null when the host cannot be slugified (no record then).
 */
function recordIdOf (scopeStreamId: string, counterparty: { username: string; host: string }, n = 0): string | null {
  let hostSlug: string;
  try {
    hostSlug = slugifyHost(counterparty.host);
  } catch (_e) {
    return null;
  }
  const digest = createHash('sha256')
    .update(scopeStreamId + '\n' + counterparty.username.toLowerCase() + '\n' + hostSlug)
    .digest('hex').slice(0, 32);
  return ID_PREFIX + digest + (n > 0 ? '_' + n : '');
}

function isRecordEvent (event: Record<string, unknown> | null | undefined, scopeStreamId: string): event is Record<string, unknown> & { id: string; content: RelationshipContent } {
  if (event == null || event.type !== C.ET_RELATIONSHIP || event.deleted != null || typeof event.id !== 'string') return false;
  if (!Array.isArray(event.streamIds) || !event.streamIds.includes(scopeStreamId)) return false;
  return event.content != null && typeof event.content === 'object';
}

/**
 * The record of (scope, counterparty), and the id a new one would take: every
 * id is read, in order; the first that holds a record wins, wherever it is. An
 * id holding nothing does not end the lookup: a deletion record at a lower id
 * may have been removed past its retention (`versioning.deletionRecords`)
 * while the record lives at a higher one. The first free id is where a new
 * record goes, only when no id holds one. `freeId` is null when every id is
 * taken (a record deleted at each of them).
 */
async function findRecord (deps: RecordDeps, userId: string, scopeStreamId: string, counterparty: Identity): Promise<{ record: StoredRecord | null; freeId: string | null }> {
  const getOne = deps.mall.events?.getOne;
  if (getOne == null) return { record: null, freeId: null };
  let freeId: string | null = null;
  for (let n = 0; n <= MAX_SUFFIX; n++) {
    const id = recordIdOf(scopeStreamId, counterparty, n);
    if (id == null) return { record: null, freeId: null };
    const event = await getOne.call(deps.mall.events, userId, id);
    if (event == null) {
      if (freeId == null) freeId = id;
      continue;
    }
    // A record of another identity with the same slug (two counterparties
    // that shared it before the slug conflict check) is passed over like a
    // deleted one: each keeps its own record.
    if (isRecordEvent(event, scopeStreamId) && !namesAnotherIdentity(event.content, counterparty)) {
      return { record: { eventId: id, content: event.content }, freeId: null };
    }
  }
  return { record: null, freeId };
}

function notify (deps: RecordDeps, userId: string, eventId: string): void {
  try { deps.notifyEventChanged?.(userId, { id: eventId }); } catch (_e) { /* best-effort */ }
}

/**
 * Record an accept the requester side processed: create the record, or mark
 * the existing one `live` with the latest accept's values. Skipped for an
 * accept whose scope could not be resolved (`appCode` 'unknown').
 */
async function recordAccept (params: {
  userId: string;
  scopeStreamId: string;
  appCode: string;
  counterparty: Identity;
  inviteEventId: string | null;
  mode: RelationshipMode | null;
  membership: boolean;
  features: { chat: boolean; systemMessaging: boolean; reach?: boolean };
  delegable?: boolean;
  deps: RecordDeps;
}): Promise<RecordOutcome> {
  const { userId, scopeStreamId, appCode, counterparty, deps } = params;
  if (appCode === 'unknown' || typeof scopeStreamId !== 'string' || scopeStreamId.length === 0) return { ok: true, skipped: 'scope-unknown' };
  const events = deps.mall.events;
  if (events?.getOne == null || events.create == null || events.updateWithMerge == null) return { ok: true, skipped: 'mall-events-unavailable' };
  const acceptedAt = nowSeconds(deps);
  const values = {
    counterparty: { username: counterparty.username, host: counterparty.host },
    scopeStreamId,
    appCode,
    inviteEventId: params.inviteEventId ?? null,
    mode: params.mode ?? null,
    membership: params.membership === true,
    features: {
      chat: params.features?.chat === true,
      systemMessaging: params.features?.systemMessaging === true,
      reach: params.features?.reach === true,
    },
    ...(typeof params.delegable === 'boolean' ? { delegable: params.delegable } : {}),
    state: 'live' as const,
    acceptedAt,
  };
  try {
    // Two tries: a concurrent accept of the same counterparty may take the
    // free id between the read and the create; the second try updates it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { record, freeId } = await findRecord(deps, userId, scopeStreamId, counterparty);
      if (record != null) {
        let applied = false;
        await events.updateWithMerge(userId, record.eventId, (stored: MallStoredEventLike) => {
          if (stored.type !== C.ET_RELATIONSHIP) return null;
          const content: Record<string, unknown> = { ...((stored.content as Record<string, unknown> | null) ?? {}), ...values };
          delete content.endedAt;
          delete content.endedBy;
          applied = true;
          return { ...stored, content, modified: nowSeconds(deps), modifiedBy: C.SYSTEM_ACCESS_ID };
        });
        if (!applied) return { ok: true, eventId: record.eventId, skipped: 'not-a-record' };
        notify(deps, userId, record.eventId);
        return { ok: true, eventId: record.eventId, written: 'updated' };
      }
      if (freeId == null) {
        deps.logger?.warn?.('cmc/relationshipRecord: every id of the record is taken (by deleted records, or records of other counterparties with the same slug); not recorded', { userId, scopeStreamId });
        return { ok: true, skipped: 'ids-taken' };
      }
      try {
        await events.create(userId, {
          id: freeId,
          streamIds: [scopeStreamId],
          type: C.ET_RELATIONSHIP,
          time: acceptedAt,
          content: values,
          createdBy: C.SYSTEM_ACCESS_ID,
          modifiedBy: C.SYSTEM_ACCESS_ID,
        });
      } catch (err: unknown) {
        if (provisioning.isAlreadyExistsError(err)) continue;
        throw err;
      }
      notify(deps, userId, freeId);
      return { ok: true, eventId: freeId, written: 'created' };
    }
    return { ok: false, reason: 'cmc-relationship-record-contended' };
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/relationshipRecord: the accept could not be recorded', {
      userId, scopeStreamId, error: String((err as Error)?.message || err),
    });
    return { ok: false, reason: 'cmc-relationship-record-failed' };
  }
}

/**
 * Whether a stored record names exactly this counterparty: user name lower
 * case, host lower case with the port (not the lossy slug).
 */
function namesCounterparty (record: StoredRecord, counterparty: Identity): boolean {
  return sameIdentity(record.content?.counterparty, counterparty);
}

/** Whether a record's content names a counterparty, and another one than this. */
function namesAnotherIdentity (content: RelationshipContent | null | undefined, counterparty: Identity): boolean {
  const stored = content?.counterparty;
  if (typeof stored?.username !== 'string' || typeof stored?.host !== 'string') return false;
  return !sameIdentity(stored, counterparty);
}

/**
 * Mark the record of (scope, counterparty) `ended`, unless it is ended
 * already or a later accept revived it (`acceptedAt` after `endedAt`).
 * `endedAt` is the caller's (read right after its delete); now by default.
 * A record whose stored counterparty is not this one is left as it is.
 */
async function endRecord (params: {
  userId: string;
  scopeStreamId: string;
  counterparty: Identity;
  endedBy: EndedBy;
  endedAt?: number;
  deps: RecordDeps;
}): Promise<RecordOutcome> {
  const { userId, scopeStreamId, counterparty, endedBy, deps } = params;
  const events = deps.mall.events;
  if (events?.getOne == null || events.updateWithMerge == null) return { ok: true, skipped: 'mall-events-unavailable' };
  const endedAt = typeof params.endedAt === 'number' && Number.isFinite(params.endedAt) ? params.endedAt : nowSeconds(deps);
  try {
    const { record } = await findRecord(deps, userId, scopeStreamId, counterparty);
    if (record == null) return { ok: true, skipped: 'no-record' };
    // `findRecord` passes over a record naming another identity: what is
    // left here is a record naming no well-formed counterparty at all.
    if (!namesCounterparty(record, counterparty)) return { ok: true, eventId: record.eventId, skipped: 'counterparty-mismatch' };
    let skipped: string | null = null;
    await events.updateWithMerge(userId, record.eventId, (stored: MallStoredEventLike) => {
      const content = (stored.content as Record<string, unknown> | null) ?? {};
      if (stored.type !== C.ET_RELATIONSHIP) { skipped = 'not-a-record'; return null; }
      if (content.state === 'ended') { skipped = 'already-ended'; return null; }
      if (typeof content.acceptedAt === 'number' && content.acceptedAt > endedAt) { skipped = 'accepted-since'; return null; }
      return { ...stored, content: { ...content, state: 'ended', endedAt, endedBy }, modified: nowSeconds(deps), modifiedBy: C.SYSTEM_ACCESS_ID };
    });
    if (skipped != null) return { ok: true, eventId: record.eventId, skipped };
    notify(deps, userId, record.eventId);
    return { ok: true, eventId: record.eventId, written: 'updated' };
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/relationshipRecord: the end could not be recorded', {
      userId, scopeStreamId, error: String((err as Error)?.message || err),
    });
    return { ok: false, reason: 'cmc-relationship-record-failed' };
  }
}

/**
 * Turn `reach` off on the record of a requester-side relationship access (the
 * accepting side turned it off, or refused a reach stamp as `reach-off`).
 * Only narrows: never sets it on. A record without one, or of another side,
 * is left alone.
 */
async function recordReachOff (params: { userId: string; access: CmcAccessLike | null | undefined; deps: RecordDeps }): Promise<RecordOutcome> {
  const { userId, deps } = params;
  const cmc = params.access?.clientData?.cmc;
  if (cmc == null || !Object.prototype.hasOwnProperty.call(cmc, 'capabilityId')) return { ok: true, skipped: 'not-requester-side' };
  const scopeStreamId = relationshipKey.scopeOfAccess(params.access);
  const cp = cmc.counterparty;
  if (scopeStreamId == null || typeof cp?.username !== 'string' || typeof cp?.host !== 'string') return { ok: true, skipped: 'relationship-unknown' };
  const events = deps.mall.events;
  if (events?.getOne == null || events.updateWithMerge == null) return { ok: true, skipped: 'mall-events-unavailable' };
  try {
    const { record } = await findRecord(deps, userId, scopeStreamId, { username: cp.username, host: cp.host });
    if (record == null) return { ok: true, skipped: 'no-record' };
    let skipped: string | null = null;
    await events.updateWithMerge(userId, record.eventId, (stored: MallStoredEventLike) => {
      const content = (stored.content as Record<string, unknown> | null) ?? {};
      if (stored.type !== C.ET_RELATIONSHIP) { skipped = 'not-a-record'; return null; }
      const features = (content.features as Record<string, unknown> | null | undefined) ?? {};
      if (features.reach !== true) { skipped = 'already-off'; return null; }
      return { ...stored, content: { ...content, features: { ...features, reach: false } }, modified: nowSeconds(deps), modifiedBy: C.SYSTEM_ACCESS_ID };
    });
    if (skipped != null) return { ok: true, eventId: record.eventId, skipped };
    notify(deps, userId, record.eventId);
    return { ok: true, eventId: record.eventId, written: 'updated' };
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/relationshipRecord: reach could not be turned off on the record', {
      userId, scopeStreamId, error: String((err as Error)?.message || err),
    });
    return { ok: false, reason: 'cmc-relationship-record-failed' };
  }
}

/**
 * Mark the record of a relationship access that was just deleted `ended`.
 * Only on the requester side (the relationship access carries the
 * `capabilityId` key, as handleIncomingAccept stamps it): an accepter-side
 * grant has no record. A relationship accepted before records existed has
 * none either (nothing done).
 */
async function recordEnd (params: {
  userId: string;
  access: CmcAccessLike | null | undefined;
  endedBy: EndedBy;
  // When the access was deleted (read right after the delete); now by default.
  endedAt?: number;
  deps: RecordDeps;
}): Promise<RecordOutcome> {
  const cmc = params.access?.clientData?.cmc;
  if (cmc == null || !Object.prototype.hasOwnProperty.call(cmc, 'capabilityId')) return { ok: true, skipped: 'not-requester-side' };
  const scopeStreamId = relationshipKey.scopeOfAccess(params.access);
  const cp = cmc.counterparty;
  if (scopeStreamId == null || typeof cp?.username !== 'string' || typeof cp?.host !== 'string') {
    return { ok: true, skipped: 'relationship-unknown' };
  }
  return await endRecord({
    userId: params.userId,
    scopeStreamId,
    counterparty: { username: cp.username, host: cp.host },
    endedBy: params.endedBy,
    endedAt: params.endedAt,
    deps: params.deps,
  });
}

export { recordIdOf, findRecord, recordAccept, recordEnd, endRecord, recordReachOff, ID_PREFIX, MAX_SUFFIX };
export type { RelationshipContent, StoredRecord, RecordDeps, RecordOutcome, EndedBy, RelationshipMode };
