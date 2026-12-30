/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach: who may call the reach methods, over which
 * relationships, the roster (`cmc.reachRoster`) and the roster ids of one
 * relationship named by its record event (`cmc.reachId`).
 *
 * The anchors of an access are the canonical ids of its own permission
 * entries at `read` or above under `:_cmc:apps:` (every scope for the
 * personal access). A relationship is covered when its scope stream is an
 * anchor or below one, by `:`-segment prefix (the ids under `:_cmc:apps:`
 * encode their path).
 *
 * The principal is what authorizes, pays the budgets and owns the children:
 * the consent grant of an access of OAuth lineage (`grant:<id>`, read live),
 * else the calling access itself (`access:<id>`), or `personal`. A caller
 * reaches a relationship only when it AND its principal may reach
 * relationships and both anchor its scope, so a session never outlives a
 * narrowing of its grant.
 *
 * The roster names relationships by ids that mean nothing outside the account
 * (reachIds.ts) and never answers an endpoint, a token, a username, a host,
 * an access id or a stream id of the counterparty.
 *
 * `cmc.reachId` is authorized otherwise: by the caller's read permission on
 * the record event itself (the read path's rule), not by
 * `relationshipReach`; every refusal is one answer.
 */

import * as C from './constants.ts';
import { counterpartyIdOf, scopeIdOf, reachKeyOf, isReachId } from './reachIds.ts';
import type { ReachKeyMall } from './reachIds.ts';
import * as relationshipKey from './relationshipKey.ts';
import { hasReach } from './features.ts';
import { ID_PREFIX as RECORD_ID_PREFIX } from './relationshipRecord.ts';
import { slugifyHost } from './slug.ts';
import type { CmcAccessLike, CmcLogger, MallAccessesLike } from './_types.ts';
import { REACH_ANCHOR_LEVELS, anchorsOfPermissions, anchorsCover } from 'business/src/accesses/reachAnchors.ts';

type PermissionLike = { streamId?: unknown; level?: unknown; feature?: unknown; setting?: unknown };

/** The calling access, as the reach methods see it (an AccessLogic). */
type ReachCaller = {
  id?: unknown;
  type?: unknown;
  permissions?: unknown;
  clientData?: { oauth?: { dataGrantId?: unknown; grantOf?: unknown; launch?: { reach?: { id?: unknown } | null } | null } | null } | null;
  isPersonal: () => boolean;
  canReachRelationships: () => boolean;
  // Limited by a managing access at use time (`accesses.childClip: enforce`).
  isClipped?: () => boolean;
  getManagingAccess?: () => ReachCaller | null;
  _getStreamPermissionLevel?: (streamId: string) => Promise<string | null | undefined>;
};

/** A principal access row (read live), or null when gone. */
type PrincipalRow = { id?: unknown; type?: unknown; permissions?: unknown; deleted?: unknown; expires?: unknown } | null;

type Principal =
  | { kind: 'personal'; key: 'personal' }
  | { kind: 'access' | 'grant'; key: string; accessId: string };

/** What the reach methods may use of the calling access and its principal. */
type ReachAuthority = {
  principal: Principal;
  // null: every scope (personal).
  covers: (scopeStreamId: string) => boolean;
  // The launch restriction: the one counterparty id this caller may reach.
  launchReachId: string | null;
  // The OAuth client of the principal grant, when there is one.
  clientId: string | null;
};

// The anchors themselves (shared with the creation checks of an access).
const READ_LEVELS = REACH_ANCHOR_LEVELS;

/** The anchors of an access: every scope for the personal access (null). */
function reachAnchorsOf (access: { isPersonal?: () => boolean; permissions?: unknown }): string[] | null {
  if (typeof access.isPersonal === 'function' && access.isPersonal()) return null;
  return anchorsOfPermissions(access.permissions);
}

/**
 * The anchors of the calling access as it is used: for an access limited by
 * a managing access, only those it still holds at `read` or above once
 * limited (an anchor the managing access no longer reaches is dropped) AND
 * covered by the managing access's own anchors (as that one is used, in
 * turn): a managing access whose own entries anchor no scope (a `*` read)
 * reaches no relationship, so neither does what it manages.
 */
async function callerAnchorsOf (caller: ReachCaller): Promise<string[] | null> {
  const anchors = reachAnchorsOf(caller);
  if (anchors == null || caller.isClipped?.() !== true || caller._getStreamPermissionLevel == null) return anchors;
  const manager = caller.getManagingAccess?.() ?? null;
  const managerAnchors = manager == null ? null : await callerAnchorsOf(manager);
  const kept: string[] = [];
  for (const anchor of anchors) {
    const level = await caller._getStreamPermissionLevel(anchor);
    if (typeof level === 'string' && READ_LEVELS.has(level) && anchorsCover(managerAnchors, anchor)) kept.push(anchor);
  }
  return kept;
}

function holdsReach (permissions: unknown): boolean {
  return Array.isArray(permissions) &&
    (permissions as PermissionLike[]).some((p) => p?.feature === 'relationshipReach' && p.setting === 'allowed');
}

function baseOf (id: unknown): string | null {
  return typeof id === 'string' && id.length > 0 ? id.split(':')[0] : null;
}

/**
 * The principal of a caller, before it is judged; null (refused) for an
 * access of OAuth lineage that names no grant (no such row is written: a
 * future shape fails closed).
 */
function reachPrincipalOf (caller: ReachCaller): Principal | null {
  if (caller.isPersonal()) return { kind: 'personal', key: 'personal' };
  const oauth = caller.clientData?.oauth;
  if (oauth != null && typeof oauth === 'object') {
    const grantId = baseOf(oauth.dataGrantId) ?? (typeof oauth.grantOf === 'string' ? baseOf(caller.id) : null);
    if (grantId != null) return { kind: 'grant', key: 'grant:' + grantId, accessId: grantId };
    return null;
  }
  const own = baseOf(caller.id) ?? '';
  return { kind: 'access', key: 'access:' + own, accessId: own };
}

type AuthorityDeps = {
  // The principal grant, read live by its base id (null: gone).
  readAccess: (accessId: string) => Promise<PrincipalRow & { clientData?: { oauth?: { grantOf?: unknown } | null } | null }>;
  now?: () => number;
};

/**
 * Judge a caller and its principal: null when either may not reach
 * relationships (the `cmc-reach-forbidden` refusal), else what they may use.
 */
async function reachAuthorityOf (caller: ReachCaller, deps: AuthorityDeps): Promise<ReachAuthority | null> {
  if (!caller.canReachRelationships()) return null;
  const principal = reachPrincipalOf(caller);
  if (principal == null) return null;
  const launchId = caller.clientData?.oauth?.launch?.reach?.id;
  const launchReachId = typeof launchId === 'string' && launchId.length > 0 ? launchId : null;
  if (principal.kind === 'personal') return { principal, covers: () => true, launchReachId, clientId: null };
  const callerAnchors = (await callerAnchorsOf(caller)) ?? [];
  if (principal.kind === 'access') {
    return { principal, covers: (s) => anchorsCover(callerAnchors, s), launchReachId, clientId: null };
  }
  // The grant, read live: not deleted, not expired, holds the feature.
  const row = await deps.readAccess(principal.accessId);
  const nowSeconds = (deps.now ?? (() => Date.now() / 1000))();
  if (row == null || row.deleted != null || (typeof row.expires === 'number' && row.expires <= nowSeconds)) return null;
  if (!holdsReach(row.permissions)) return null;
  const grantAnchors = anchorsOfPermissions(row.permissions);
  const grantOf = row.clientData?.oauth?.grantOf;
  return {
    principal,
    covers: (s) => anchorsCover(callerAnchors, s) && anchorsCover(grantAnchors, s),
    launchReachId,
    clientId: typeof grantOf === 'string' ? grantOf : null,
  };
}

// --- the roster ---

type RosterEntry = {
  id: string;
  scope: string;
  state: 'active' | 'ended';
  delegable: boolean;
  reach: boolean;
  sameCore: boolean;
  since: number;
};

type RosterPage = {
  scopes: Array<{ id: string; name: string | null }>;
  entries: RosterEntry[];
  next: string | null;
};

type RosterDeps = {
  mall: ReachKeyMall & {
    accesses: MallAccessesLike;
    streams?: ReachKeyMall['streams'] & { getOneWithNoChildren?: (userId: string, streamId: string, storeId?: string | null) => Promise<unknown> };
  };
  isLocalCounterparty?: (counterparty: { username: string; host: string }) => Promise<boolean> | boolean;
  logger?: CmcLogger;
};

const ROSTER_DEFAULT_LIMIT = 500;
const ROSTER_MAX_LIMIT = 1000;

type RecordEvent = { id: string; content: Record<string, unknown> };

/** The opaque cursor of (since, record event id). */
function encodeCursor (since: number, id: string): string {
  return Buffer.from(JSON.stringify([since, id])).toString('base64url');
}

function decodeCursor (cursor: unknown): [number, string] | null {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'string' ? [v[0], v[1]] : null;
  } catch (_e) {
    return null;
  }
}

/** The requester-side relationship accesses (handshake completed or not), by scope and counterparty. */
function requesterRelationships (accesses: CmcAccessLike[]): CmcAccessLike[] {
  return accesses.filter((a) => {
    const cmc = a?.clientData?.cmc;
    return cmc?.role === C.ROLE_COUNTERPARTY && cmc != null && Object.prototype.hasOwnProperty.call(cmc, 'capabilityId');
  });
}

function sameIdentityLoose (a: { username?: unknown; host?: unknown } | null | undefined, b: { username?: unknown; host?: unknown } | null | undefined): boolean {
  return typeof a?.username === 'string' && typeof b?.username === 'string' && typeof a?.host === 'string' && typeof b?.host === 'string' &&
    a.username.toLowerCase() === b.username.toLowerCase() && a.host.toLowerCase() === b.host.toLowerCase();
}

/** The relationship access of a record (scope + counterparty), or null. */
function accessOfRecord (relationships: CmcAccessLike[], record: RecordEvent): CmcAccessLike | null {
  const scope = record.content.scopeStreamId;
  return relationships.find((a) => relationshipKey.scopeOfAccess(a) === scope &&
    sameIdentityLoose(a.clientData?.cmc?.counterparty, record.content.counterparty as { username?: unknown; host?: unknown })) ?? null;
}

/** Whether the requester's relationship access completed the handshake (it holds the grant endpoint). */
function handshakeCompleted (access: CmcAccessLike | null): boolean {
  const ep = access?.clientData?.cmc?.counterparty?.apiEndpoint;
  return typeof ep === 'string' && ep.length > 0;
}

/**
 * Whether the invite asked a delegable grant: the record's own value, else
 * the invite read by id (a missing invite counts as not delegable). `cache`:
 * one read per distinct invite per call.
 */
async function delegableOf (deps: RosterDeps, userId: string, record: RecordEvent, cache: Map<string, boolean>): Promise<boolean> {
  if (typeof record.content.delegable === 'boolean') return record.content.delegable;
  const inviteEventId = record.content.inviteEventId;
  if (typeof inviteEventId !== 'string' || deps.mall.events.getOne == null) return false;
  const known = cache.get(inviteEventId);
  if (known !== undefined) return known;
  let delegable = false;
  try {
    const invite = await deps.mall.events.getOne(userId, inviteEventId);
    delegable = invite?.type === C.ET_REQUEST &&
      ((invite.content as { request?: { accessType?: unknown } } | undefined)?.request?.accessType === 'app');
  } catch (_e) { /* not delegable */ }
  cache.set(inviteEventId, delegable);
  return delegable;
}

async function isLocal (deps: RosterDeps, counterparty: { username?: unknown; host?: unknown }): Promise<boolean> {
  if (deps.isLocalCounterparty == null || typeof counterparty?.username !== 'string' || typeof counterparty?.host !== 'string') return false;
  try {
    return (await deps.isLocalCounterparty({ username: counterparty.username, host: counterparty.host })) === true;
  } catch (_e) {
    return false;
  }
}

type StoredEventLike = { id?: unknown; type?: unknown; deleted?: unknown; streamIds?: unknown; content?: unknown } | null | undefined;

/**
 * A relationship record (not a membership) with a usable counterparty and
 * scope, or null: the roster's per-event checks.
 */
function recordOfEvent (e: StoredEventLike): RecordEvent | null {
  if (e?.type !== C.ET_RELATIONSHIP || e.deleted != null || typeof e.id !== 'string') return null;
  const content = e.content as Record<string, unknown> | null | undefined;
  if (content == null || typeof content !== 'object' || content.membership === true || typeof content.scopeStreamId !== 'string') return null;
  const cp = content.counterparty as { username?: unknown; host?: unknown } | null | undefined;
  if (typeof cp?.username !== 'string' || typeof cp?.host !== 'string') return null;
  return { id: e.id, content };
}

/**
 * The record of one event read by id, for `cmc.reachId`: the roster's checks,
 * plus the record id shape and the record standing on its own scope stream
 * (the read permission is judged on the event's streams, the answer names the
 * content's scope: they must be the same stream).
 */
function lookupRecordOf (e: StoredEventLike): RecordEvent | null {
  const record = recordOfEvent(e);
  if (record == null || !record.id.startsWith(RECORD_ID_PREFIX)) return null;
  const streamIds = e?.streamIds;
  if (!Array.isArray(streamIds) || !streamIds.includes(record.content.scopeStreamId)) return null;
  return record;
}

/** Every relationship record of the account (not memberships), with a usable counterparty and scope. */
async function relationshipRecords (deps: RosterDeps, userId: string): Promise<RecordEvent[]> {
  const events = await deps.mall.events.get(userId, { types: [C.ET_RELATIONSHIP], limit: 100_000 });
  const out: RecordEvent[] = [];
  for (const e of events ?? []) {
    const record = recordOfEvent(e as StoredEventLike);
    if (record != null) out.push(record);
  }
  return out;
}

/**
 * Whether a relationship may be reached, as the roster says it: the live
 * requester-side relationship access's feature when that access exists, else
 * the record's.
 */
function reachOf (access: CmcAccessLike | null, record: RecordEvent): boolean {
  return access != null ? hasReach(access.clientData?.cmc?.features) : hasReach(record.content.features);
}

/**
 * The launch restriction of a caller (`clientData.oauth.launch.reach`):
 * absent or null, none; a reach id, that counterparty only; anything else
 * restricts to nothing (fails closed).
 */
function launchRestrictionOf (caller: { clientData?: unknown } | null | undefined): { restricted: boolean; id: string | null } {
  const oauth = (caller?.clientData as { oauth?: unknown } | null | undefined)?.oauth;
  const launch = oauth != null && typeof oauth === 'object' ? (oauth as { launch?: unknown }).launch : undefined;
  const reach = launch != null && typeof launch === 'object' ? (launch as { reach?: unknown }).reach : undefined;
  if (reach == null) return { restricted: false, id: null };
  const id = typeof reach === 'object' ? (reach as { id?: unknown }).id : undefined;
  return { restricted: true, id: isReachId(id) ? id : null };
}

type LookupEntry = { id: string; scope: string; state: 'active' | 'ended'; delegable: boolean; reach: true; sameCore: boolean };
type LookupDeps = RosterDeps & {
  // Whether the caller reads this event (the read path's own rule).
  canRead: (event: unknown) => Promise<boolean>;
};

/**
 * The roster ids of the relationship whose record event is `eventId`, for a
 * caller that reads that record; null for every refusal (one answer). The
 * accesses read, the key and the local-index lookup happen only for a record
 * the caller reads and that has reach.
 */
async function lookupEntry (deps: LookupDeps, userId: string, eventId: string,
  launch: { restricted: boolean; id: string | null }): Promise<LookupEntry | null> {
  const getOne = deps.mall.events.getOne;
  if (getOne == null) throw new Error('cmc/reachRoster: the mall view cannot read an event by id');
  const event = await getOne.call(deps.mall.events, userId, eventId);
  const record = lookupRecordOf(event as StoredEventLike);
  if (record == null || record.id !== eventId) return null;
  const counterparty = record.content.counterparty as { username: string; host: string };
  try {
    slugifyHost(counterparty.host);
  } catch (_e) {
    return null;
  }
  if (!(await deps.canRead(event))) return null;
  if (launch.restricted && launch.id == null) return null;

  const accesses = await deps.mall.accesses.get(userId, {});
  const access = accessOfRecord(requesterRelationships(Array.isArray(accesses) ? accesses : []), record);
  if (!reachOf(access, record)) return null;

  const key = await reachKeyOf({ mall: deps.mall, logger: deps.logger }, userId);
  const id = counterpartyIdOf(key, counterparty);
  if (id == null) return null;
  if (launch.restricted && id !== launch.id) return null;
  // `state` and `delegable` as the roster computes them (an ended
  // relationship whose reach is still true is answered: the caller reads
  // `state`, not the record's own snapshot).
  const live = record.content.state === 'live' && access != null && handshakeCompleted(access);
  return {
    id,
    scope: scopeIdOf(key, record.content.scopeStreamId as string),
    state: live ? 'active' : 'ended',
    delegable: await delegableOf(deps, userId, record, new Map()),
    reach: true,
    sameCore: await isLocal(deps, counterparty),
  };
}

async function streamNameOf (deps: RosterDeps, userId: string, streamId: string): Promise<string | null> {
  try {
    const s = await deps.mall.streams?.getOneWithNoChildren?.(userId, streamId, null) as { name?: unknown } | null | undefined;
    return typeof s?.name === 'string' ? s.name : null;
  } catch (_e) {
    return null;
  }
}

/**
 * The roster page of `authority` on the account of `userId`. `scope`: a
 * scope id to filter on (one the caller does not anchor: an empty page).
 */
async function buildRoster (deps: RosterDeps, userId: string, authority: ReachAuthority,
  query: { scope?: unknown; limit?: unknown; after?: unknown } = {}): Promise<RosterPage> {
  const key = await reachKeyOf({ mall: deps.mall, logger: deps.logger }, userId);
  const limitAsked = typeof query.limit === 'number' ? query.limit : Number(query.limit);
  const limit = Number.isInteger(limitAsked) && limitAsked > 0 ? Math.min(limitAsked, ROSTER_MAX_LIMIT) : ROSTER_DEFAULT_LIMIT;
  const after = decodeCursor(query.after);
  const scopeFilter = typeof query.scope === 'string' && query.scope.length > 0 ? query.scope : null;
  if (scopeFilter != null && !isReachId(scopeFilter)) return { scopes: [], entries: [], next: null };

  const accesses = await deps.mall.accesses.get(userId, {});
  const relationships = requesterRelationships(Array.isArray(accesses) ? accesses : []);
  const records = (await relationshipRecords(deps, userId)).filter((r) => authority.covers(r.content.scopeStreamId as string));

  type Row = { record: RecordEvent; id: string; scope: string; since: number };
  const rows: Row[] = [];
  for (const record of records) {
    const id = counterpartyIdOf(key, record.content.counterparty as { username: string; host: string });
    if (id == null) continue;
    if (authority.launchReachId != null && id !== authority.launchReachId) continue;
    const scope = scopeIdOf(key, record.content.scopeStreamId as string);
    if (scopeFilter != null && scope !== scopeFilter) continue;
    const since = typeof record.content.acceptedAt === 'number' ? record.content.acceptedAt : 0;
    rows.push({ record, id, scope, since });
  }
  rows.sort((a, b) => (a.since - b.since) || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0));

  const scopeStreams = new Map<string, string>();
  for (const r of rows) scopeStreams.set(r.scope, r.record.content.scopeStreamId as string);
  const scopes: RosterPage['scopes'] = [];
  for (const [id, streamId] of scopeStreams) scopes.push({ id, name: await streamNameOf(deps, userId, streamId) });

  const start = after == null
    ? 0
    : rows.findIndex((r) => r.since > after[0] || (r.since === after[0] && r.record.id > after[1]));
  const pageRows = start < 0 ? [] : rows.slice(start, start + limit);
  const cache = new Map<string, boolean>();
  const entries: RosterEntry[] = [];
  for (const r of pageRows) {
    const access = accessOfRecord(relationships, r.record);
    const live = r.record.content.state === 'live' && access != null && handshakeCompleted(access);
    entries.push({
      id: r.id,
      scope: r.scope,
      state: live ? 'active' : 'ended',
      delegable: await delegableOf(deps, userId, r.record, cache),
      reach: reachOf(access, r.record),
      sameCore: await isLocal(deps, r.record.content.counterparty as { username?: unknown; host?: unknown }),
      since: r.since,
    });
  }
  const last = pageRows[pageRows.length - 1];
  const more = start >= 0 && start + limit < rows.length;
  return { scopes, entries, next: more && last != null ? encodeCursor(last.since, last.record.id) : null };
}

export {
  ROSTER_DEFAULT_LIMIT,
  ROSTER_MAX_LIMIT,
  anchorsOfPermissions,
  reachAnchorsOf,
  anchorsCover,
  reachPrincipalOf,
  reachAuthorityOf,
  requesterRelationships,
  accessOfRecord,
  handshakeCompleted,
  relationshipRecords,
  recordOfEvent,
  lookupRecordOf,
  reachOf,
  launchRestrictionOf,
  lookupEntry,
  buildRoster,
};
export type { ReachCaller, ReachAuthority, Principal, PrincipalRow, RosterDeps, RosterEntry, RosterPage, RecordEvent, AuthorityDeps, LookupEntry, LookupDeps };
