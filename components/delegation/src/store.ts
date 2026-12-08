/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: data-access layer.
 *
 * Reads and writes the delegation relationship substrate through the mall
 * (streams + events + accesses), NEVER through the api-server routes. This is
 * deliberate: the guard hooks reject every `:_delegation:*` write that
 * arrives over the generic routes, so the ONLY legitimate writer is the plugin
 * itself, reaching storage directly here, the pattern the
 * cross-account-messaging plugin uses for its own internal namespace.
 *
 * Every function takes a `mall` (the record writes also a clock) so the
 * orchestration and its tests can inject fakes. No api-server imports. Record
 * ids are minted here (cuid2); the record seal is the process-wide one set by
 * the host (`recordSeal.ts`).
 *
 * The credentials the records keep (see `recordSeal.ts`) are sealed here and
 * only here: at the writes (`createAnchor`, `createMirror`, the content
 * merges of `updateAnchorContent` / `updateMirrorContent`, `convertRecord`)
 * and opened at the reads that return a record (`listAnchors`, `listMirrors`,
 * `findAnchorBy*`, `findMirrorBy*`, `openRecord`). A record read with a clear
 * value (written by an earlier release) is converted on that read. The
 * `*Stored` reads return records as stored (credentials sealed); the rest of
 * the plugin reads credentials in clear only.
 */

import { createId } from '@paralleldrive/cuid2';
import { getLogger } from '@pryv/boiler';
import * as C from './constants.ts';
import { DelegationErrorIds } from './errorIds.ts';
import { delegationError } from './delegationError.ts';
import type { AnchorContent, MirrorContent } from './model.ts';
import { ANCHOR_SEALED_FIELDS, MIRROR_SEALED_FIELDS, sealedFieldsOf, clearFieldsOf, sealedContent, sealedIncoming, openedContent } from './recordSeal.ts';

// ------------------------------------------------------------------ mall shape

type StreamCreateParams = { id: string; parentId?: string | null; name: string; clientData?: Record<string, unknown> };
type EventLike = {
  id?: string;
  streamIds?: string[];
  type: string;
  time?: number;
  content: Record<string, unknown>;
};
type AccessCreateParams = {
  type: string;
  name: string;
  token?: string;
  permissions?: Array<{ streamId: string; level: string }>;
  clientData?: Record<string, unknown>;
  expires?: number | null;
};
type AccessRow = {
  id: string;
  token?: string;
  apiEndpoint?: string;
  name?: string;
  type?: string;
  expires?: number | null;
  serial?: number | null;
  clientData?: { delegation?: Record<string, unknown> } | null;
};

type MallLike = {
  streams: {
    create: (userId: string, params: StreamCreateParams) => Promise<unknown>;
    delete?: (userId: string, params: { id: string }) => Promise<unknown>;
  };
  events: {
    create: (userId: string, params: Partial<EventLike>) => Promise<EventLike>;
    get: (userId: string, params?: Record<string, unknown>) => Promise<EventLike[]>;
    getOne?: (userId: string, eventId: string) => Promise<EventLike | null>;
    getHistory?: (userId: string, eventId: string) => Promise<EventLike[]>;
    update: (userId: string, params: Record<string, unknown>) => Promise<unknown>;
    // Read-merge-write of one event: `merge` receives the event as stored at
    // write time and returns the full event to write, or null to write
    // nothing. A missing event throws. `skipVersioning`: no history version
    // of the content before the write.
    updateWithMerge: (userId: string, eventId: string, merge: (stored: EventLike) => EventLike | null,
      transaction?: unknown, opts?: { skipVersioning?: boolean }) => Promise<EventLike | null>;
    delete?: (userId: string, params: Record<string, unknown>) => Promise<unknown>;
  };
  accesses: {
    create: (userId: string, params: AccessCreateParams) => Promise<AccessRow>;
    get: (userId: string, params?: Record<string, unknown>) => Promise<AccessRow[]>;
    update?: (userId: string, params: Record<string, unknown>) => Promise<unknown>;
    delete?: (userId: string, params: { id: string }) => Promise<unknown>;
    // The one token write: a delegate token access only, compare-and-set on
    // `previousToken` (the generic `update` never writes a token).
    rotateDelegateToken?: (userId: string, params: { id: string; previousToken: string; token: string }) => Promise<{ rotated: boolean; access: AccessRow }>;
  };
};

// -------------------------------------------------------------- parent streams

/**
 * Idempotently ensure the two plugin-owned parent streams exist for a user:
 * `:_delegation:` (reserved root) and `:_delegation:_internal`, plus both
 * per-role parents (`:delegates` for B's anchors, `:controlled` for A's
 * mirrors), whatever role the account plays. Safe to call before any write;
 * tolerates already-exists.
 */
async function ensureParents (mall: MallLike, userId: string): Promise<void> {
  await ignoreExists(mall.streams.create(userId, {
    id: C.NS, parentId: null, name: 'Account delegation',
  }));
  await ignoreExists(mall.streams.create(userId, {
    id: C.NS_INTERNAL, parentId: C.NS, name: 'Account delegation (internal)',
  }));
  await ignoreExists(mall.streams.create(userId, {
    id: C.delegatesStreamId(), parentId: C.NS_INTERNAL, name: 'Delegates',
  }));
  await ignoreExists(mall.streams.create(userId, {
    id: C.controlledStreamId(), parentId: C.NS_INTERNAL, name: 'Controlled accounts',
  }));
}

// --------------------------------------------------------------------- anchors

// ----------------------------------------------------- credentials at rest

/** A record as stored, with its content opened; one read in clear is also sealed in storage, best effort (see `convertRecord`). */
async function openedRecord (mall: MallLike, userId: string, event: EventLike): Promise<EventLike> {
  const fields = sealedFieldsOf(event?.type);
  if (event == null || fields.length === 0) return event;
  const { content, clear } = openedContent(userId, event.id, event.content || {}, fields);
  if (clear.length > 0) {
    try {
      await convertRecord(mall, userId, event.id);
    } catch (err) {
      // The clear value is still returned: the next read, or the operator command, converts it.
      logConversionFailure(userId, event.id, err);
    }
  }
  return content === event.content ? event : { ...event, content };
}

/** Records whose failed conversion was logged by this process (once each, bounded). */
const conversionFailureLogged = new Set<string>();
function logConversionFailure (userId: string, eventId: unknown, err: unknown): void {
  const key = JSON.stringify([userId, eventId]);
  if (conversionFailureLogged.has(key)) return;
  if (conversionFailureLogged.size >= 10000) conversionFailureLogged.clear();
  conversionFailureLogged.add(key);
  try {
    getLogger('delegation:store').error('delegation record ' + JSON.stringify(eventId) + ' of user ' + JSON.stringify(userId) +
      ': its credentials could not be sealed (' + String((err as Error)?.message ?? err) + ')');
  } catch (_e) { /* logger not initialised (unit context) */ }
}

/**
 * Seal the credential fields a record still holds in clear (written by an
 * earlier release), on the record as stored at write time: `modified` and
 * `modifiedBy` untouched, no history version (the clear value is not
 * archived). Idempotent and safe between processes: true when it wrote,
 * false when nothing was left in clear (or the record is not a delegation
 * record). Throws when there is a value to seal and no seal is configured,
 * and when the event is gone.
 */
async function convertRecord (mall: MallLike, userId: string, eventId: string | undefined): Promise<boolean> {
  if (eventId == null) return false;
  const written = await mall.events.updateWithMerge(userId, eventId, (stored) => {
    const fields = sealedFieldsOf(stored?.type);
    if (clearFieldsOf(stored?.content, fields).length === 0) return null;
    return { ...stored, content: sealedContent(userId, eventId, stored.content || {}, fields) };
  }, undefined, { skipVersioning: true });
  return written != null;
}

// ------------------------------------------------------------------- reads
//
// An account's records are read by status or by relationship id, the
// condition being part of the query: records of one status (pending invites
// another account can send) never push records of another status out of a
// read. A lookup by name opens the one record it returns, nothing else.

type RecordKind = 'anchor' | 'mirror';
type ListOpts = { status?: string; relId?: string; limit?: number; skip?: number; sortAscending?: boolean };

function kindQuery (kind: RecordKind): { streamId: string; type: string } {
  return kind === 'anchor'
    ? { streamId: C.delegatesStreamId(), type: C.ET_ANCHOR }
    : { streamId: C.controlledStreamId(), type: C.ET_MIRROR };
}

/**
 * One page of records of `kind`, as stored (credentials not opened), newest
 * first unless `sortAscending`. `raw`: how many events the store returned (a
 * page is full when it is `limit`). The `status` / `relId` conditions are
 * part of the query; the records are checked against them again.
 */
async function readPage (kind: RecordKind, mall: MallLike, userId: string, opts: ListOpts): Promise<{ events: EventLike[]; raw: number }> {
  const { streamId, type } = kindQuery(kind);
  const content: Array<Record<string, unknown>> = [];
  if (opts.status != null) content.push({ field: 'content', path: ['status'], op: 'eq', value: opts.status });
  if (opts.relId != null) content.push({ field: 'content', path: ['relId'], op: 'eq', value: opts.relId });
  const events = (await mall.events.get(userId, {
    streams: [{ any: [streamId] }],
    types: [type],
    ...(content.length > 0 ? { content } : {}),
    limit: opts.limit ?? C.READ_PAGE,
    ...(opts.skip != null && opts.skip > 0 ? { skip: opts.skip } : {}),
    ...(opts.sortAscending === true ? { sortAscending: true } : {}),
  })) || [];
  return {
    raw: events.length,
    events: events.filter((e) => e?.type === type &&
      (opts.status == null || e.content?.status === opts.status) &&
      (opts.relId == null || e.content?.relId === opts.relId)),
  };
}

/**
 * Every record of `kind` (in `status` when given), as stored, newest first:
 * pages of `READ_PAGE` up to `READ_MAX_PAGES`, then `truncated`. A record
 * written between two pages shifts the next page: duplicates are dropped.
 */
async function readAllStored (kind: RecordKind, mall: MallLike, userId: string, status?: string): Promise<{ events: EventLike[]; truncated: boolean }> {
  const seen = new Set<string>();
  const out: EventLike[] = [];
  for (let page = 0; page < C.READ_MAX_PAGES; page++) {
    const { events, raw } = await readPage(kind, mall, userId, { status, skip: page * C.READ_PAGE });
    for (const e of events) {
      const key = String(e.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
    if (raw < C.READ_PAGE) return { events: out, truncated: false };
  }
  return { events: out, truncated: true };
}

/**
 * Visit every record of `kind`, as stored, with no ceiling: every page is read
 * first, then each record is visited. A visit may delete records of the same
 * account (a release whose notice comes back to this account deletes its
 * record): read first, no page shifts under the walk and no record is
 * skipped. `readError`: a page could not be read; the records read before it
 * are still visited.
 */
async function eachStoredRecord (kind: RecordKind, mall: MallLike, userId: string, visit: (event: EventLike) => Promise<void>): Promise<{ readError: unknown }> {
  const seen = new Set<string>();
  const all: EventLike[] = [];
  let readError: unknown = null;
  for (let skip = 0; ; skip += C.READ_PAGE) {
    let page: { events: EventLike[]; raw: number };
    try {
      page = await readPage(kind, mall, userId, { skip });
    } catch (err) {
      readError = err;
      break;
    }
    for (const e of page.events) {
      const key = String(e.id);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(e);
    }
    if (page.raw < C.READ_PAGE) break;
  }
  for (const e of all) await visit(e);
  return { readError };
}

/**
 * The anchor events of a user as stored (credentials not opened), one page:
 * with `status` / `relId` the anchors matching it only (the condition is part
 * of the query, so the page counts those anchors only).
 */
async function listAnchorsStored (mall: MallLike, userId: string, opts: ListOpts = {}): Promise<EventLike[]> {
  return (await readPage('anchor', mall, userId, opts)).events;
}

/**
 * Whether the account is the controlled side of any delegation relationship:
 * an anchor in any status (a pending request, an active or a stale
 * relationship), until the account detaches it. Read as stored, nothing
 * opened. An account whose delegation streams do not exist has none; any
 * other read failure throws (the callers refuse, they never assume "none").
 */
async function hasDelegationAnchor (mall: MallLike, userId: string): Promise<boolean> {
  let anchors: EventLike[];
  try {
    anchors = await listAnchorsStored(mall, userId, { limit: 1 });
  } catch (err: unknown) {
    const e = err as { id?: string; data?: { id?: string } };
    const id = e?.id || e?.data?.id;
    if (id === 'unknown-referenced-resource' || id === 'unknown-resource') return false;
    throw err;
  }
  return anchors.length > 0;
}

/** The mirror events of a user as stored (credentials not opened), one page; see `listAnchorsStored`. */
async function listMirrorsStored (mall: MallLike, userId: string, opts: ListOpts = {}): Promise<EventLike[]> {
  return (await readPage('mirror', mall, userId, opts)).events;
}

/**
 * The first record of `kind` whose clear username (`controlled.username` of
 * a mirror, `delegate.username` of an anchor, any case) is `username`,
 * looked for status by status in the given order, credentials opened. When
 * no status matches and a status read was cut, throws (503): "not found" is
 * never answered from a partial read.
 */
async function findByName (kind: RecordKind, mall: MallLike, userId: string, username: string, statuses: readonly string[]): Promise<EventLike | null> {
  const target = String(username).toLowerCase();
  const nameOf = (e: EventLike): unknown => kind === 'mirror'
    ? (e.content as MirrorContent | undefined)?.controlled?.username
    : (e.content as AnchorContent | undefined)?.delegate?.username;
  const cut: string[] = [];
  for (const status of statuses) {
    const { events, truncated } = await readAllStored(kind, mall, userId, status);
    const match = events.find((e) => String(nameOf(e) ?? '').toLowerCase() === target);
    if (match != null) return await openedRecord(mall, userId, match);
    if (truncated) cut.push(status);
  }
  if (cut.length > 0) {
    try {
      getLogger('delegation:store').warn('delegation records of user ' + JSON.stringify(userId) + ' too many to look one up (' + kind + ', ' + cut.join(', ') + ')');
    } catch (_e) { /* logger not initialised (unit context) */ }
    throw delegationError(DelegationErrorIds.DELIVERY_FAILED, 'Too many delegation records to look this one up', 503);
  }
  return null;
}

/** The record of `kind` of a relationship, credentials opened; null when there is none. */
async function findByRelId (kind: RecordKind, mall: MallLike, userId: string, relId: string): Promise<EventLike | null> {
  const { events } = await readPage(kind, mall, userId, { relId: String(relId), limit: 2 });
  return events.length > 0 ? await openedRecord(mall, userId, events[0]) : null;
}

// ------------------------------------------------------------ invite expiry

/**
 * When a pending invite expires (unix seconds): its `expiresAt`, else (an
 * invite recorded by an earlier release) 30 days after it was requested,
 * which no invite ever outlived.
 */
function inviteExpiresAt (event: EventLike): number {
  const c = (event?.content || {}) as { expiresAt?: unknown; requestedAt?: unknown };
  if (typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt)) return c.expiresAt;
  const since = typeof c.requestedAt === 'number' && Number.isFinite(c.requestedAt) ? c.requestedAt : (event?.time ?? 0);
  return since + C.LEGACY_INVITE_TTL_SECONDS;
}

/** True for a pending invite past its expiry. */
function isExpiredInvite (event: EventLike, now: number): boolean {
  return event?.content?.status === C.STATUS.INVITE && inviteExpiresAt(event) <= now;
}

/** Runs one removal; a failure is skipped (the next write retries it). */
async function bestEffort (step: () => Promise<unknown>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (_e) {
    return false;
  }
}

/**
 * Delete the expired invites among `rows` (records of `kind` as stored, read
 * by the caller, oldest first), at most `EXPIRED_SWEEP_MAX`, best effort.
 * Returns the ids of the records deleted.
 *
 * - mirrors (the delegate's side): with the notify access an interrupted
 *   accept may have left;
 * - anchors (the requester's side): with their invite capability. Expiry is
 *   the anchor's `expiresAt`, else its capability's, else 30 days after the
 *   request (a missing capability counts only then). An invite sent for an
 *   account transfer is never deleted here: the transfer flow reads it as
 *   expired and withdraws it itself. Nothing is sent to the delegate's core:
 *   its mirror expires by the same rule.
 */
async function sweepExpiredInvites (kind: RecordKind, mall: MallLike, userId: string, rows: EventLike[], now: number): Promise<Set<string>> {
  const deleted = new Set<string>();
  const pending = rows.filter((r) => r?.content?.status === C.STATUS.INVITE);
  if (pending.length === 0) return deleted;
  if (kind === 'mirror') {
    const expired = pending.filter((r) => isExpiredInvite(r, now)).slice(0, C.EXPIRED_SWEEP_MAX);
    if (expired.length === 0) return deleted;
    const relIds = new Set(expired.map((r) => String(r.content.relId)));
    await bestEffort(async () => {
      for (const a of (await mall.accesses.get(userId, {})) || []) {
        const d = a?.clientData?.delegation as { kind?: string; relId?: string } | undefined;
        if (d?.kind === C.CLIENTDATA_KIND.NOTIFY && relIds.has(String(d.relId))) await deleteAccessById(mall, userId, a.id);
      }
    });
    for (const r of expired) if (await bestEffort(() => deleteMirror(mall, userId, r))) deleted.add(String(r.id));
    return deleted;
  }
  const candidates = pending.filter((r) => (r.content as AnchorContent).purpose !== C.PURPOSE_ACCOUNT_TRANSFER);
  if (candidates.length === 0) return deleted;
  // The capabilities, by relationship: needed for an anchor without its own
  // expiry, and to delete the capability of an expired one.
  let capabilities: Map<string, AccessRow> | null = null;
  const needCapabilities = candidates.some((r) => {
    const own = (r.content as AnchorContent).expiresAt;
    return typeof own !== 'number' || own <= now;
  });
  if (needCapabilities) {
    const ok = await bestEffort(async () => {
      capabilities = new Map();
      for (const a of (await mall.accesses.get(userId, {})) || []) {
        const d = a?.clientData?.delegation as { kind?: string; relId?: string } | undefined;
        if (d?.kind === C.CLIENTDATA_KIND.INVITE_CAPABILITY && d.relId != null) capabilities.set(String(d.relId), a);
      }
    });
    if (!ok) return deleted;
  }
  const caps = capabilities as Map<string, AccessRow> | null;
  const expired = candidates.filter((r) => {
    const c = r.content as AnchorContent;
    if (typeof c.expiresAt === 'number') return c.expiresAt <= now;
    const capability = caps?.get(String(c.relId));
    if (capability != null && typeof capability.expires === 'number') return capability.expires <= now;
    return inviteExpiresAt(r) <= now;
  }).slice(0, C.EXPIRED_SWEEP_MAX);
  for (const r of expired) {
    const capability = caps?.get(String(r.content.relId));
    if (capability != null && !(await bestEffort(() => deleteAccessById(mall, userId, capability.id)))) continue;
    if (await bestEffort(() => deleteAnchor(mall, userId, r))) deleted.add(String(r.id));
  }
  return deleted;
}

/** A stored record with its credentials opened (see `openedRecord`). */
async function openRecord (mall: MallLike, userId: string, event: EventLike): Promise<EventLike> {
  return await openedRecord(mall, userId, event);
}

/**
 * The form of a record to hand to `mall.events.delete`: the record as stored
 * (the store may write the given event as a history version or a deletion
 * record, which must never hold an opened credential). A credential the
 * stored record still holds in clear (its conversion failed) is dropped: a
 * deleted record needs none. Without `getOne`, the given event without its
 * credential fields.
 */
async function storedFormForDelete (mall: MallLike, userId: string, event: EventLike): Promise<EventLike> {
  const fields = sealedFieldsOf(event.type);
  if (mall.events.getOne != null && event.id != null) {
    const stored = await mall.events.getOne(userId, event.id);
    if (stored != null) {
      const clear = clearFieldsOf(stored.content, fields);
      if (clear.length === 0) return stored;
      const content: Record<string, unknown> = { ...(stored.content || {}) };
      for (const f of clear) delete content[f];
      return { ...stored, content };
    }
  }
  const content: Record<string, unknown> = { ...(event.content || {}) };
  for (const f of fields) delete content[f];
  return { ...event, content };
}

/** The anchor events (B-side) of a user, every status, credentials opened (up to `READ_MAX_PAGES` pages). */
async function listAnchors (mall: MallLike, userId: string): Promise<EventLike[]> {
  const out: EventLike[] = [];
  for (const e of (await readAllStored('anchor', mall, userId)).events) out.push(await openedRecord(mall, userId, e));
  return out;
}

const ALL_STATUSES: readonly string[] = [C.STATUS.ACTIVE, C.STATUS.INVITE, C.STATUS.STALE];

/** The anchor of the delegate named `delegateUsername` (any case), looked for in `statuses` in that order. */
async function findAnchorByDelegate (mall: MallLike, userId: string, delegateUsername: string, statuses: readonly string[] = ALL_STATUSES): Promise<EventLike | null> {
  return await findByName('anchor', mall, userId, delegateUsername, statuses);
}

async function findAnchorByRelId (mall: MallLike, userId: string, relId: string): Promise<EventLike | null> {
  return await findByRelId('anchor', mall, userId, relId);
}

/**
 * Create a record, its credential fields sealed under an id minted first (the
 * envelope context names it). Throws, writing no record (the parent streams
 * may be created), when a credential is given and no seal is configured.
 * Returns the record with its content in clear.
 */
async function createRecord (mall: MallLike, userId: string, streamId: string, type: string, content: Record<string, unknown>, now: () => number): Promise<EventLike> {
  await ensureParents(mall, userId);
  const id: string = createId();
  // Every credential handed in is sealed, a `sealed:`-looking one included.
  const stored = sealedIncoming(userId, id, content, sealedFieldsOf(type));
  const event = await mall.events.create(userId, { id, streamIds: [streamId], type, time: now(), content: stored });
  // The envelopes name this id: a store that kept another one would make
  // every credential of the record unreadable at its first read.
  if (event?.id !== id) throw new Error('delegation-store: the store did not keep the minted record id');
  return { ...event, content };
}

async function createAnchor (mall: MallLike, userId: string, content: AnchorContent, now: () => number): Promise<EventLike> {
  return createRecord(mall, userId, C.delegatesStreamId(), C.ET_ANCHOR, content as unknown as Record<string, unknown>, now);
}

async function updateAnchorContent (mall: MallLike, userId: string, anchor: EventLike, patch: Partial<AnchorContent>): Promise<void> {
  await mergeEventContent(mall, userId, anchor.id, patch, undefined, ANCHOR_SEALED_FIELDS);
}

async function deleteAnchor (mall: MallLike, userId: string, anchor: EventLike): Promise<void> {
  if (mall.events.delete == null || anchor?.id == null) return;
  // The mall's events.delete derives the store from the ORIGINAL event (its id
  // + streamIds), so pass the whole anchor, not just { id }: as stored.
  await ignoreNotFound(mall.events.delete(userId, await storedFormForDelete(mall, userId, anchor)));
}

// --------------------------------------------------------------------- mirrors

/** The mirror events (A-side) of a user, every status, credentials opened (up to `READ_MAX_PAGES` pages). */
async function listMirrors (mall: MallLike, userId: string): Promise<EventLike[]> {
  const out: EventLike[] = [];
  for (const e of (await readAllStored('mirror', mall, userId)).events) out.push(await openedRecord(mall, userId, e));
  return out;
}

/** The mirror of the controlled account named `controlledUsername` (any case), looked for in `statuses` in that order. */
async function findMirrorByControlled (mall: MallLike, userId: string, controlledUsername: string, statuses: readonly string[] = ALL_STATUSES): Promise<EventLike | null> {
  return await findByName('mirror', mall, userId, controlledUsername, statuses);
}

async function findMirrorByRelId (mall: MallLike, userId: string, relId: string): Promise<EventLike | null> {
  return await findByRelId('mirror', mall, userId, relId);
}

async function createMirror (mall: MallLike, userId: string, content: MirrorContent, now: () => number): Promise<EventLike> {
  return createRecord(mall, userId, C.controlledStreamId(), C.ET_MIRROR, content as unknown as Record<string, unknown>, now);
}

async function updateMirrorContent (mall: MallLike, userId: string, mirror: EventLike, patch: Partial<MirrorContent>): Promise<void> {
  await mergeEventContent(mall, userId, mirror.id, patch, undefined, MIRROR_SEALED_FIELDS);
}

async function deleteMirror (mall: MallLike, userId: string, mirror: EventLike): Promise<void> {
  if (mall.events.delete == null || mirror?.id == null) return;
  // See deleteAnchor: pass the whole mirror, as stored, so the mall can resolve its store.
  await ignoreNotFound(mall.events.delete(userId, await storedFormForDelete(mall, userId, mirror)));
}

// -------------------------------------------------------------------- accesses

/**
 * Mint a plugin-managed marker access. The access carries NO stream
 * permissions: authorization for the controlled-side methods keys entirely on
 * the forge-protected `clientData.delegation` marker plus the anchor state, not
 * on stream reach (the controlled-side method authorizes on the marker).
 * Returns the storage row (with token + apiEndpoint attached by the mall
 * accesses adapter).
 */
async function mintMarkerAccess (mall: MallLike, userId: string, params: {
  name: string;
  clientDataDelegation: Record<string, unknown>;
  expires?: number | null;
}): Promise<AccessRow> {
  return mall.accesses.create(userId, {
    type: 'shared',
    name: params.name,
    permissions: [],
    clientData: { delegation: params.clientDataDelegation },
    expires: params.expires ?? null,
  });
}

/** Find a delegation-marker access by relId + kind. */
async function findMarkerAccess (mall: MallLike, userId: string, relId: string, kind: string): Promise<AccessRow | null> {
  const list = await mall.accesses.get(userId, {});
  for (const a of (list || [])) {
    const d = a?.clientData?.delegation as { kind?: string; relId?: string } | undefined;
    if (d != null && d.kind === kind && d.relId === relId) return a;
  }
  return null;
}

/** Every access carrying a marker of `kind` for `relId`. */
async function findMarkerAccesses (mall: MallLike, userId: string, relId: string, kind: string): Promise<AccessRow[]> {
  const list = await mall.accesses.get(userId, {});
  return (list || []).filter((a) => {
    const d = a?.clientData?.delegation as { kind?: string; relId?: string } | undefined;
    return d != null && d.kind === kind && d.relId === relId;
  });
}

async function deleteAccessById (mall: MallLike, userId: string, accessId: string): Promise<void> {
  if (mall.accesses.delete == null) return;
  await ignoreNotFound(mall.accesses.delete(userId, { id: accessId }));
}

/** Find an access by its exact (name, type) pair: the login-flow lookup key. */
async function findAccessByNameType (mall: MallLike, userId: string, name: string, type: string): Promise<AccessRow | null> {
  const list = await mall.accesses.get(userId, {});
  for (const a of (list || [])) {
    if (a?.name === name && a?.type === type) return a;
  }
  return null;
}

/**
 * Mint a session-backed personal access: the delegate PAT. Mirrors the
 * login-flow personal-access creation: an explicit session-id token, a
 * deterministic `name` (the login appId), and the forge-protected
 * `clientData.delegation` marker. The mall accesses adapter stamps the returned
 * row's `apiEndpoint` (the controlled account's endpoint carrying this token).
 */
async function mintPersonalAccess (mall: MallLike, userId: string, params: {
  name: string;
  token: string;
  clientDataDelegation: Record<string, unknown>;
}): Promise<AccessRow> {
  return mall.accesses.create(userId, {
    type: 'personal',
    name: params.name,
    token: params.token,
    permissions: [],
    clientData: { delegation: params.clientDataDelegation },
    expires: null,
  });
}

/**
 * Rotate a delegate PAT's token to a new session id (compare-and-set on the
 * token read before). Returns the row as stored after the call, with its
 * `apiEndpoint`: it carries the token another concurrent issue wrote when that
 * issue won.
 */
async function rotateDelegatePatToken (mall: MallLike, userId: string, accessId: string, previousToken: string, token: string): Promise<AccessRow> {
  if (mall.accesses.rotateDelegateToken == null) {
    throw new Error('delegation-store: mall.accesses.rotateDelegateToken not available');
  }
  return (await mall.accesses.rotateDelegateToken(userId, { id: accessId, previousToken, token })).access;
}

/**
 * Update an existing access in place (marker refresh on PAT re-issue; a token
 * in `update` is never written, see rotateDelegatePatToken). Returns the
 * persisted row with a freshly stamped `apiEndpoint`.
 */
async function updateAccessFields (mall: MallLike, userId: string, accessId: string, update: Record<string, unknown>): Promise<AccessRow> {
  if (mall.accesses.update == null) {
    throw new Error('delegation-store: mall.accesses.update not available');
  }
  return (await mall.accesses.update(userId, { id: accessId, update })) as AccessRow;
}

/**
 * Merge `patch` into the content of the event `eventId` as stored at write
 * time (other fields, and content keys the patch does not name, are kept as
 * stored, so an update landed since the caller's read survives). Stamps
 * `modified` (the given time, else the write time) and `modifiedBy` (the
 * platform's reserved access id: the plugin, not an access, made the change).
 * `sealedFields`: the credential fields of a delegation record, sealed in the
 * merged content: the patch's always (a `sealed:`-looking value handed in is
 * sealed too), and any the stored record still held in clear; throws,
 * writing nothing, when one must be sealed and no seal is configured. A
 * record still holding a clear credential (its first-read conversion failed)
 * is written without a history version, so that version does not archive it.
 */
async function mergeEventContent (mall: MallLike, userId: string, eventId: string | undefined, patch: object, modified?: number,
  sealedFields: readonly string[] = []): Promise<void> {
  if (eventId == null) throw new Error('delegation-store: cannot update an event without an id');
  const sealedPatch = sealedFields.length > 0 ? sealedIncoming(userId, eventId, patch, sealedFields) : patch;
  let opts: { skipVersioning?: boolean } | undefined;
  if (sealedFields.length > 0 && mall.events.getOne != null) {
    const current = await mall.events.getOne(userId, eventId);
    if (clearFieldsOf(current?.content, sealedFields).length > 0) opts = { skipVersioning: true };
  }
  await mall.events.updateWithMerge(userId, eventId, (stored) => {
    const merged = { ...(stored.content || {}), ...sealedPatch };
    const content = sealedFields.length > 0 ? sealedContent(userId, eventId, merged, sealedFields) : merged;
    const next: EventLike & { modified?: number; modifiedBy?: string } = { ...stored, content };
    next.modified = modified ?? Date.now() / 1000;
    next.modifiedBy = C.SYSTEM_ACCESS_ID;
    return next;
  }, undefined, opts);
}

/**
 * Merge `patch` into the content of the event `eventId` (any stream, e.g. a
 * consent accept event of the CMC plugin) and stamp `modified`, so a
 * `modifiedSince` reader sees the change. The patch lands on the event as
 * stored at write time, not on the copy read here. False when the event is
 * gone or the mall cannot read one event by id; nothing is written then.
 *
 * Versioned (no `skipVersioning`): the CMC status stamps skip it so a version
 * row never snapshots a credential, but an event patched here is terminal and
 * already scrubbed, and its history is part of the record.
 */
async function patchEventContent (mall: MallLike, userId: string, eventId: string, patch: Record<string, unknown>, modified: number): Promise<boolean> {
  if (mall.events.getOne == null) return false;
  const event = await mall.events.getOne(userId, eventId);
  if (event == null) return false;
  await mergeEventContent(mall, userId, eventId, patch, modified);
  return true;
}

// -------------------------------------------------------------------- helpers

async function ignoreExists<T> (p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err: unknown) {
    const e = err as { id?: string; data?: { id?: string }; message?: string };
    const id = e?.id || e?.data?.id;
    if (id === 'item-already-exists' || id === 'duplicate') return undefined;
    const msg = String(e?.message || err).toLowerCase();
    if (msg.includes('already exists') || msg.includes('duplicate')) return undefined;
    throw err;
  }
}

/**
 * A removal of something already gone succeeds. Judged on the error id only:
 * a message is no evidence (a storage failure may well say "unknown"), and
 * what a caller then believes removed can be a live credential.
 */
async function ignoreNotFound<T> (p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err: unknown) {
    const e = err as { id?: string; data?: { id?: string } };
    const id = e?.id || e?.data?.id;
    if (id === 'unknown-resource' || id === 'unknown-referenced-resource') return undefined;
    throw err;
  }
}

export type { MallLike, EventLike, AccessRow, RecordKind, ListOpts };
export {
  ensureParents,
  readAllStored,
  eachStoredRecord,
  openRecord,
  inviteExpiresAt,
  isExpiredInvite,
  sweepExpiredInvites,
  listAnchorsStored,
  hasDelegationAnchor,
  listMirrorsStored,
  convertRecord,
  listAnchors,
  findAnchorByDelegate,
  findAnchorByRelId,
  createAnchor,
  updateAnchorContent,
  deleteAnchor,
  listMirrors,
  findMirrorByControlled,
  findMirrorByRelId,
  createMirror,
  updateMirrorContent,
  deleteMirror,
  mintMarkerAccess,
  findMarkerAccess,
  findMarkerAccesses,
  deleteAccessById,
  findAccessByNameType,
  mintPersonalAccess,
  rotateDelegatePatToken,
  updateAccessFields,
  patchEventContent,
};
