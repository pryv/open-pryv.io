/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach: `cmc.reachAccess`, the mint of a
 * short-lived read-only access on the accepting account through the consent
 * grant this account holds.
 *
 * Gate, in order, nothing leaving this core before the bound is read: the
 * caller and its principal (the method), one ask token of the principal, the
 * shape of the request, the launch restriction, the relationship (an entry
 * the caller and the principal anchor, its handshake completed), this side's
 * copy (`reach` true, the invite delegable), `cmc:reach:sameCoreOnly`, the
 * peer-host policy; then the in-flight lock, one mint token, and the bound:
 * the grant read live (`grantBound.ts`, the member mint's rule unchanged),
 * of type `app`, every level `read`.
 *
 * Every "this caller cannot reach this entry now" is one answer,
 * `cmc-reach-unavailable` (400), with no detail.
 *
 * The endpoint is answered once: never stored, logged or audited. The ledger
 * record (reachLedger.ts) is written before it is answered.
 */

import * as C from './constants.ts';
import * as outbound from './outbound.ts';
import { CmcErrorIds } from './errorIds.ts';
import { readGrantBound, withinBound, defaultPermissionsOf, screenAskedPermissions } from './grantBound.ts';
import type { StreamPermissionLike, GrantBound } from './grantBound.ts';
import { grantKeyOf } from './memberLedger.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import * as peerHostGate from './peerHostGate.ts';
import { deletePeerAccess } from './peerAccessDelete.ts';
import { counterpartyIdOf, scopeIdOf, reachKeyOf } from './reachIds.ts';
import { requesterRelationships, handshakeCompleted } from './reachRoster.ts';
import type { ReachAuthority } from './reachRoster.ts';
import * as relationshipKey from './relationshipKey.ts';
import { hasReach } from './features.ts';
import { isActorName, isStampString } from './reachStamp.ts';
import type { ReachActor } from './reachStamp.ts';
import * as ledger from './reachLedger.ts';
import * as reachOff from './reachOff.ts';
import type { MemberMintRegistry } from './memberMintRegistry.ts';
import type { CmcAccessLike, CmcLogger, MallLike, OutboundDeps } from './_types.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';

type ReachSettingsLike = { sameCoreOnly: boolean; minTtl: number; defaultTtl: number; maxTtl: number; inFlightWaitMs: number };

type ReachAccessDeps = OutboundDeps & {
  mall: MallLike;
  settings: ReachSettingsLike;
  registry: MemberMintRegistry;
  isLocalCounterparty?: (counterparty: { username: string; host: string }) => Promise<boolean> | boolean;
  peerPolicy?: PeerHostPolicy;
  logger?: CmcLogger;
  now?: () => number;
};

type ReachAccessInput = { id?: unknown; scope?: unknown; permissions?: unknown; expireAfter?: unknown };

/** What the audit row records (never a token, an endpoint or a counterparty's name). */
type ReachAuditRecord = {
  principal: string;
  clientId: string | null;
  entryId: string | null;
  relationshipAccessId?: string;
  scopeStreamId?: string;
  permissionDigest?: string;
  childAccessId?: string;
  expires?: number;
  reason?: string;
};

type ReachAccessOutcome =
  | { ok: true; access: { id: string; apiEndpoint: string; expires: number }; reused: boolean; audit: ReachAuditRecord }
  | { ok: false; status: number; id: string; message: string; data?: Record<string, unknown>; retryAfterSeconds?: number; audit: ReachAuditRecord };

// Per worker: one in-flight mint per (principal, relationship); a second call
// waits (bounded), then takes the reuse path.
const inFlight = new Map<string, Promise<void>>();

function sleep (ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function acquireInFlight (key: string, waitMs: number): Promise<(() => void) | null> {
  const deadline = Date.now() + waitMs;
  while (inFlight.has(key)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await Promise.race([inFlight.get(key), sleep(remaining)]);
  }
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  inFlight.set(key, done);
  return () => {
    if (inFlight.get(key) === done) inFlight.delete(key);
    release();
  };
}

function childApiEndpoint (grantApiEndpoint: string, token: string): string {
  const { base } = outbound.parseApiEndpoint(grantApiEndpoint);
  const u = new URL(base);
  u.username = token;
  return u.toString();
}

function slugOf (v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'app';
}

type PeerAccess = { id?: string; token?: string; expires?: number | null; permissions?: Array<{ streamId?: string; level?: string }> };

/** The child as stored carries exactly the permissions asked (the `none` carve-outs and feature entries aside). */
function childCarries (child: PeerAccess, permissions: StreamPermissionLike[]): boolean {
  const have = new Set((child.permissions ?? [])
    .filter((p) => typeof p?.streamId === 'string' && p.level !== 'none')
    .map((p) => (C.canonicalLocalStreamId(p.streamId) as string) + '|' + p.level));
  const want = new Set(permissions.map((p) => (C.canonicalLocalStreamId(p.streamId) as string) + '|' + p.level));
  if (have.size !== want.size) return false;
  for (const k of want) if (!have.has(k)) return false;
  return true;
}

function peerErrorOf (body: unknown): { id?: string; reason?: string } {
  const err = (body as { error?: { id?: unknown; data?: { id?: unknown; reason?: unknown } } } | null | undefined)?.error;
  const id = typeof err?.data?.id === 'string' ? err.data.id : typeof err?.id === 'string' ? err.id : undefined;
  const reason = typeof err?.data?.reason === 'string' ? err.data.reason : undefined;
  return { id, reason };
}

const PEER_ERROR_ID_RE = /^[A-Za-z0-9-]{1,100}$/;

/** `Retry-After` when the accepting core's cap of live reach accesses is reached. */
const ACCEPTING_CORE_CAP_RETRY_SECONDS = 60;

/**
 * The reach child named `name` among the accesses the grant manages: expired
 * (its id), live, or none (not listed, or listed but not a reach child); null
 * when the list could not be read.
 */
async function reachNamesakeOf (grantApiEndpoint: string, name: string, now: () => number, peerDeps: () => OutboundDeps):
Promise<{ kind: 'expired'; id: string } | { kind: 'live' } | { kind: 'none' } | null> {
  let r: outbound.DeliverResult;
  try {
    r = await outbound.requestPeer({ apiEndpoint: grantApiEndpoint, method: 'GET', path: 'accesses?includeExpired=true', deps: peerDeps() });
  } catch (_e) {
    return null;
  }
  if (!r.ok) return null;
  const list = (r.body as { accesses?: Array<PeerAccess & { name?: unknown; clientData?: { cmc?: { role?: unknown } } }> } | null)?.accesses;
  if (!Array.isArray(list)) return null;
  const found = list.find((a) => a?.name === name && a.clientData?.cmc?.role === C.ROLE_REACH_CHILD);
  if (found == null || typeof found.id !== 'string') return { kind: 'none' };
  return typeof found.expires === 'number' && found.expires < now() ? { kind: 'expired', id: found.id } : { kind: 'live' };
}

/** The invite this side published (it says whether the grant is delegable). */
async function readInvite (mall: MallLike, userId: string, access: CmcAccessLike): Promise<{ request?: { accessType?: unknown } } | null> {
  const cmc = access.clientData?.cmc as Record<string, unknown> | undefined;
  if (mall.events?.getOne == null) return null;
  for (const id of [cmc?.inviteEventId, cmc?.offerEventId, cmc?.requestEventId]) {
    if (typeof id !== 'string' || id.length === 0) continue;
    try {
      const ev = await mall.events.getOne(userId, id);
      if (ev != null && ev.type === C.ET_REQUEST && ev.content != null && typeof ev.content === 'object') return ev.content as { request?: { accessType?: unknown } };
    } catch (_e) { /* next id */ }
  }
  return null;
}

/**
 * The reach access. `actor`: the application it is for, built by the method
 * from server-owned values only.
 */
async function handleReachAccess (params: {
  userId: string;
  authority: ReachAuthority;
  actor: ReachActor;
  input: ReachAccessInput;
  deps: ReachAccessDeps;
}): Promise<ReachAccessOutcome> {
  const { userId, authority, actor, input, deps } = params;
  const { mall, settings, registry } = deps;
  const now = deps.now ?? (() => Date.now() / 1000);
  const principal = authority.principal.key;
  const audit: ReachAuditRecord = { principal, clientId: authority.clientId, entryId: typeof input.id === 'string' ? input.id : null };
  const refuse = (status: number, id: string, message: string, extra: { data?: Record<string, unknown>; retryAfterSeconds?: number } = {}): ReachAccessOutcome =>
    ({ ok: false, status, id, message, ...extra, audit: { ...audit, reason: id } });
  const unavailable = (): ReachAccessOutcome => refuse(400, CmcErrorIds.REACH_UNAVAILABLE, 'This relationship cannot be reached now.');

  // The budgets are the principal's on this account: a principal key alone
  // (`personal`) is the same on every account of the core.
  const budgetKey = userId + '/' + principal;

  // 3. One ask token of the principal, never given back.
  const ask = await registry.reserve('ask', budgetKey);
  if (!ask.ok) return refuse(429, CmcErrorIds.REACH_RATE_LIMITED, 'Too many reach requests; retry later.', { retryAfterSeconds: ask.retryAfterSeconds });

  // 4. Shape.
  const screened = screenAskedPermissions(input.permissions);
  if (!screened.ok) return refuse(400, CmcErrorIds.REACH_PERMISSIONS_NOT_SUBSET, 'The permissions asked are not read entries on data streams.', { data: screened.detail });
  const asked = screened.permissions;
  const notRead = asked?.find((p) => p.level !== 'read');
  if (notRead != null) return refuse(400, CmcErrorIds.REACH_PERMISSIONS_NOT_SUBSET, 'A reach access reads only.', { data: { streamId: notRead.streamId, level: notRead.level } });
  let ttl = settings.defaultTtl;
  if (input.expireAfter != null) {
    if (typeof input.expireAfter !== 'number' || !Number.isFinite(input.expireAfter) || input.expireAfter < settings.minTtl || input.expireAfter > settings.maxTtl) {
      return refuse(400, CmcErrorIds.REACH_EXPIRY_OUT_OF_RANGE, 'expireAfter must lie within [' + settings.minTtl + ', ' + settings.maxTtl + '] seconds.',
        { data: { minTtl: settings.minTtl, maxTtl: settings.maxTtl } });
    }
    ttl = input.expireAfter;
  }
  if (!isActorName(actor.name) || (actor.clientId !== undefined && !isStampString(actor.clientId))) {
    return refuse(400, CmcErrorIds.REACH_UNAVAILABLE, 'The application name cannot be stamped.');
  }

  // 5. The launch restriction.
  if (authority.launchReachId != null && input.id !== authority.launchReachId) return unavailable();

  // 6. The relationship.
  const key = await reachKeyOf({ mall: { events: mall.events!, streams: mall.streams }, logger: deps.logger }, userId);
  const accesses = await mall.accesses.get(userId, {});
  const candidates = requesterRelationships(Array.isArray(accesses) ? accesses : []).filter((a) => {
    const scope = relationshipKey.scopeOfAccess(a);
    const cp = a.clientData?.cmc?.counterparty;
    if (scope == null || typeof cp?.username !== 'string' || typeof cp?.host !== 'string') return false;
    if (!authority.covers(scope) || !handshakeCompleted(a)) return false;
    if (counterpartyIdOf(key, { username: cp.username, host: cp.host }) !== input.id) return false;
    return input.scope == null || scopeIdOf(key, scope) === input.scope;
  });
  if (candidates.length === 0) return unavailable();
  if (candidates.length > 1 && input.scope == null) {
    return refuse(400, CmcErrorIds.REACH_SCOPE_REQUIRED, 'This counterparty is in several scopes: name one (`scope`).');
  }
  const relationship = candidates[0];
  const scopeStreamId = relationshipKey.scopeOfAccess(relationship) as string;
  const counterparty = relationship.clientData!.cmc!.counterparty as { username: string; host: string };
  audit.relationshipAccessId = String(relationship.id);
  audit.scopeStreamId = scopeStreamId;

  // 7. This side's copy: reach on, the invite delegable.
  if (!hasReach(relationship.clientData?.cmc?.features)) return unavailable();
  const invite = await readInvite(mall, userId, relationship);
  if (invite?.request?.accessType !== 'app') return unavailable();

  // 8. Another core, another platform.
  if (settings.sameCoreOnly) {
    let local = false;
    try { local = (await deps.isLocalCounterparty?.(counterparty)) === true; } catch (_e) { local = false; }
    if (!local) return unavailable();
  }
  const hostRefused = peerHostGate.peerHostFailure(deps, counterparty.host, { userId, stage: 'relationship', direction: 'outbound' });
  if (hostRefused != null) return refuse(503, CmcErrorIds.REACH_PEER_UNREACHABLE, 'The accepting platform is not one this platform exchanges with.');
  const grantApiEndpoint = peerEndpointOf(relationship, 'counterparty');
  if (typeof grantApiEndpoint !== 'string') return unavailable();

  // 9. The in-flight lock, then one mint token (given back on a reuse or a failure).
  const lockKey = principal + '|' + String(relationship.id);
  const release = await acquireInFlight(lockKey, settings.inFlightWaitMs);
  if (release == null) return refuse(429, CmcErrorIds.REACH_IN_FLIGHT, 'A reach request for this relationship is in flight; retry.', { retryAfterSeconds: 1 });
  let mintVia: 'shared' | 'local' | null = null;
  try {
    const mint = await registry.reserve('mint', budgetKey);
    if (!mint.ok) return refuse(429, CmcErrorIds.REACH_RATE_LIMITED, 'Too many new reach accesses; retry later.', { retryAfterSeconds: mint.retryAfterSeconds });
    mintVia = mint.via;
    const giveBack = async () => {
      if (mintVia != null) { const via = mintVia; mintVia = null; await registry.refund('mint', budgetKey, via); }
    };
    const timeoutMs = deps.timeoutMs ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    const peerDeps = (): OutboundDeps => ({ fetch: deps.fetch, logger: deps.logger, timeoutMs: Math.max(1, deadline - Date.now()) } as OutboundDeps);

    // 10. The bound.
    const read = await readGrantBound({ grantApiEndpoint, deps: peerDeps() });
    if (!read.ok) {
      await giveBack();
      if (read.reason === CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE) {
        const retryAfterMs = (read.detail as { retryAfterMs?: number } | undefined)?.retryAfterMs;
        return refuse(503, CmcErrorIds.REACH_PEER_UNREACHABLE, 'The accepting core could not be reached.',
          retryAfterMs != null ? { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) } : {});
      }
      return unavailable();
    }
    const bound: GrantBound = read.bound;
    if (bound.type !== 'app') { await giveBack(); return unavailable(); }
    // The grant as read for this call: a child minted under another bound is
    // replaced once, and the new one follows the grant as it now stands.
    const boundDigest = ledger.storedDigestOf(bound.data, true);
    let permissions: StreamPermissionLike[];
    if (asked != null) {
      const within = withinBound(asked, bound);
      if (!within.ok) { await giveBack(); return refuse(400, CmcErrorIds.REACH_PERMISSIONS_NOT_SUBSET, 'The permissions asked are not within the consent grant.', { data: within.detail }); }
      permissions = asked.map((p) => ({ streamId: p.streamId, level: 'read' }));
    } else {
      permissions = defaultPermissionsOf(bound).filter((p) => p.level === 'read');
      if (permissions.length === 0) {
        await giveBack();
        return refuse(400, CmcErrorIds.REACH_PERMISSIONS_NOT_SUBSET, 'The consent grant has no readable stream.', { data: { reason: 'grant-has-no-readable-stream' } });
      }
    }
    const permissionDigest = ledger.permissionDigestOf(permissions);
    audit.permissionDigest = permissionDigest;
    const recordId = ledger.recordIdOf(principal, String(relationship.id), permissionDigest);
    const grantKey = grantKeyOf(grantApiEndpoint);
    const ledgerDeps = { mall: { events: mall.events!, streams: mall.streams }, logger: deps.logger, now };

    // 11. Reuse, or mint.
    const answer = (child: { id: string; token: string; expires: number }, reused: boolean): ReachAccessOutcome => {
      audit.childAccessId = child.id;
      audit.expires = child.expires;
      return { ok: true, access: { id: child.id, apiEndpoint: childApiEndpoint(grantApiEndpoint, child.token), expires: child.expires }, reused, audit };
    };
    // The recorded child: answered again, `gone` (404), `stale` (to be
    // replaced), or `unreachable` (the accepting core could not say: the
    // record is kept and nothing is minted, so no child leaves the ledger).
    const tryReuse = async (record: ledger.StoredReachRecord | null): Promise<{ id: string; token: string; expires: number } | 'gone' | 'stale' | 'unreachable' | null> => {
      if (record == null || record.state !== 'live' || record.grantKey !== grantKey) return null;
      const r = await outbound.requestPeer({ apiEndpoint: grantApiEndpoint, method: 'GET', path: 'accesses/' + encodeURIComponent(record.childAccessId), deps: peerDeps() });
      if (!r.ok) {
        if (r.reason === 'http-4xx' && r.status === 404) return 'gone';
        return 'unreachable';
      }
      const child = (r.body as { access?: PeerAccess } | null)?.access;
      const remaining = typeof child?.expires === 'number' ? child.expires - now() : 0;
      if (child?.id != null && typeof child.token === 'string' && remaining >= settings.minTtl && stillAsMinted(record, child)) {
        return { id: child.id, token: child.token, expires: child.expires as number };
      }
      return 'stale';
    };
    // A record that says what the accepting core stored at the mint is
    // compared with that (the grant may have restated entries below a
    // carve-out, which the call did not ask): the child unchanged since, and
    // the grant's bound unchanged since. A record without it (an earlier
    // release) keeps the rule "exactly the entries asked", once: the next
    // mint writes them.
    const stillAsMinted = (record: ledger.StoredReachRecord, child: PeerAccess): boolean => {
      if (typeof record.storedDigest === 'string' && typeof record.boundDigest === 'string') {
        return record.boundDigest === boundDigest && ledger.storedDigestOf(child.permissions) === record.storedDigest;
      }
      return childCarries(child, permissions);
    };

    let existing = await ledger.readRecord(ledgerDeps, userId, recordId);
    const reusable = await tryReuse(existing);
    if (reusable != null && typeof reusable === 'object') {
      await giveBack();
      return answer(reusable, true);
    }
    const peerUnreachable = (): ReachAccessOutcome => refuse(503, CmcErrorIds.REACH_PEER_UNREACHABLE, 'The accepting core could not be reached.');
    if (reusable === 'unreachable') {
      await giveBack();
      return peerUnreachable();
    }
    // A child to delete before another is minted: stale now, or left
    // residual by an earlier call. Its delete failing keeps the record
    // (`residual`, for the periodic pass) and mints nothing.
    if (existing != null && existing.grantKey === grantKey && (reusable === 'stale' || existing.state === 'residual')) {
      const del = await deletePeerAccess({ apiEndpoint: grantApiEndpoint, accessId: existing.childAccessId, deps: peerDeps });
      const deleted = del.ok || (del.reason === 'http-4xx' && del.status === 404);
      await ledger.setState(ledgerDeps, userId, recordId, existing.childAccessId, deleted ? 'deleted' : 'residual');
      if (!deleted) {
        await giveBack();
        return peerUnreachable();
      }
    } else if (reusable === 'gone' && existing != null) {
      await ledger.setState(ledgerDeps, userId, recordId, existing.childAccessId, 'absent');
    }
    existing = await ledger.readRecord(ledgerDeps, userId, recordId);

    // The create.
    const childName = 'cmc-reach--' + slugOf(actor.clientId ?? actor.name) + '--' + recordId.slice(ledger.RECORD_ID_PREFIX.length, ledger.RECORD_ID_PREFIX.length + 12) + '-' + grantKey.slice(0, 8);
    const createChild = () => outbound.requestPeer({
      apiEndpoint: grantApiEndpoint,
      method: 'POST',
      path: 'accesses',
      body: {
        type: 'shared',
        name: childName,
        permissions,
        expireAfter: ttl,
        clientData: { cmc: { role: C.ROLE_REACH_CHILD, actor: { name: actor.name, ...(actor.clientId !== undefined ? { clientId: actor.clientId } : {}) } } },
      },
      deps: peerDeps(),
    });
    let created = await createChild();
    // The name is taken (409): looked up through the grant, once per call.
    // An EXPIRED reach child of that name (its record settled while it stayed
    // on the accepting core) opens nothing: deleted, then the create is tried
    // once more. A LIVE one is never deleted: it is answered only through the
    // ledger record, by id (another worker's child). Nothing is ever reused by
    // name. Not listed, or the list unreadable: refused as before (the name
    // carries the grant key, so a child of a former grant never holds it).
    if (!created.ok && created.reason === 'http-4xx' && peerErrorOf(created.body).id === 'item-already-exists') {
      const namesake = await reachNamesakeOf(grantApiEndpoint, childName, now, peerDeps);
      if (namesake?.kind === 'expired') {
        let gone = false;
        try {
          const del = await deletePeerAccess({ apiEndpoint: grantApiEndpoint, accessId: namesake.id, deps: peerDeps });
          gone = del.ok || (del.reason === 'http-4xx' && del.status === 404);
        } catch (_e) { gone = false; }
        if (!gone) {
          await giveBack();
          return peerUnreachable();
        }
        deps.logger?.info?.('cmc/reachAccess: an expired child held the name; deleted', { userId, accessId: namesake.id });
        created = await createChild();
      } else if (namesake?.kind === 'live') {
        const winner = await tryReuse(await ledger.readRecord(ledgerDeps, userId, recordId));
        if (winner != null && typeof winner === 'object') {
          await giveBack();
          return answer(winner, true);
        }
      }
    }
    if (!created.ok) {
      await giveBack();
      if (created.reason === 'http-4xx') {
        const peer = peerErrorOf(created.body);
        if (peer.id === CmcErrorIds.REACH_STAMP_REFUSED) {
          // The accepting core holds as many live reach accesses of this
          // relationship as it allows: a wait, not a refusal of the caller.
          if (peer.reason === 'too-many') {
            return refuse(429, CmcErrorIds.REACH_RATE_LIMITED, 'The accepting core holds as many reach accesses for this relationship as it allows; retry later.',
              { retryAfterSeconds: ACCEPTING_CORE_CAP_RETRY_SECONDS, data: { reason: 'accepting-core-cap' } });
          }
          if (peer.reason === 'reach-off') {
            try {
              await reachOff.applyRequestingSideReachOff(userId, relationship, { mall: { accesses: mall.accesses, events: mall.events }, logger: deps.logger });
            } catch (_e) { /* healed at the next call */ }
          }
          return unavailable();
        }
        if (peer.id === CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN || peer.id === CmcErrorIds.REACH_STAMP_INVALID || peer.id === CmcErrorIds.STAMP_REQUIRED) return unavailable();
        if (created.status === 403) return refuse(400, CmcErrorIds.REACH_PERMISSIONS_NOT_SUBSET, 'The permissions asked are not within the consent grant.');
        const peerErrorId = peer.id != null && PEER_ERROR_ID_RE.test(peer.id) ? peer.id : undefined;
        return refuse(502, CmcErrorIds.REACH_PEER_REJECTED, 'The accepting core refused the access.', { data: { peerErrorId, httpStatus: created.status } });
      }
      const retryAfterMs = outbound.retryAfterOf(created);
      return refuse(503, CmcErrorIds.REACH_PEER_UNREACHABLE, 'The accepting core could not be reached.',
        retryAfterMs != null ? { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) } : {});
    }
    const child = (created.body as { access?: PeerAccess & { clientData?: { cmc?: { viaAccessId?: unknown } } } } | null)?.access;
    if (child?.id == null || typeof child.token !== 'string' || typeof child.expires !== 'number') {
      await giveBack();
      return refuse(502, CmcErrorIds.REACH_PEER_REJECTED, 'The accepting core answered no access.', { data: { httpStatus: created.status } });
    }
    const via = child.clientData?.cmc?.viaAccessId;
    const record: ledger.ReachLedgerRecord = {
      principal,
      relationshipAccessId: String(relationship.id),
      scopeStreamId,
      permissionDigest,
      childAccessId: child.id,
      childName,
      expires: child.expires,
      grantKey,
      viaAccessId: typeof via === 'string' ? via : null,
      state: 'live',
      stateChangedAt: now(),
      actor: { name: actor.name, ...(actor.clientId !== undefined ? { clientId: actor.clientId } : {}) },
      storedDigest: ledger.storedDigestOf(child.permissions),
      boundDigest,
    };
    // The record before the token: a record that cannot be written, or that
    // another worker wrote meanwhile, means the new child is deleted.
    let written = false;
    try {
      written = existing == null
        ? (await ledger.createRecord(ledgerDeps, userId, recordId, record)) === 'created'
        : await ledger.replaceRecord(ledgerDeps, userId, recordId, existing.childAccessId, record);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/reachAccess: the ledger record could not be written; the new child is deleted', { userId, error: String((err as Error)?.message || err) });
    }
    if (!written) {
      await deletePeerAccess({ apiEndpoint: grantApiEndpoint, accessId: child.id, deps: peerDeps });
      await giveBack();
      // Another worker's child, once.
      const winner = await tryReuse(await ledger.readRecord(ledgerDeps, userId, recordId));
      if (winner != null && typeof winner === 'object') return answer(winner, true);
      return refuse(503, CmcErrorIds.REACH_PEER_UNREACHABLE, 'The reach access could not be recorded; retry.', { retryAfterSeconds: 1 });
    }
    mintVia = null;
    return answer({ id: child.id, token: child.token, expires: child.expires }, false);
  } finally {
    if (mintVia != null) await registry.refund('mint', budgetKey, mintVia);
    release();
  }
}

export { handleReachAccess, childCarries };
export type { ReachAccessDeps, ReachAccessInput, ReachAccessOutcome, ReachAuditRecord, ReachSettingsLike };
