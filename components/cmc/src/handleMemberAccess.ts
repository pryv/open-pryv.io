/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, group accounts: a member asks for an access on a patient's
 * account (`consent/member-access-cmc`).
 *
 * The trigger is written on the group account by a membership access, on a
 * scope stream it holds `contribute` on. The group's core holds, for each
 * patient, the consent grant the patient gave (its endpoint is on the
 * relationship access the group keeps for that patient); when that grant is
 * delegable (`accessType: 'app'` in the group's own invite), the group's
 * core creates a `shared` child access on the patient's core through it,
 * bounded by the grant, short-lived, named and attributed by the server, and
 * hands the child's endpoint back ONCE in the synchronous `events.create`
 * response. Nothing on the group account ever holds the child's token.
 *
 * Two layers judge a trigger. `resolveMintTarget` is the authorisation gate
 * (run at write time by `memberAccessHooks.createMemberAccessGateHook`, so a
 * refused ask is an API error, and again here only when no write-time result
 * for the writing membership is handed over):
 *   1. the writer is a membership access (`role: 'member'`); personal and
 *      delegate tokens are refused too, a member identity comes from the
 *      membership;
 *   2. the scope asked is the trigger's stream or a descendant of it (the
 *      membership holds the trigger's stream; `:_cmc:apps:*` ids encode
 *      their path and every segment is a slug, so a prefix match on `:`
 *      segments is sound), and a relationship with the patient is held
 *      under that scope with a completed handshake (the grant endpoint);
 *      without a scope asked, the trigger stream's own relationship, else
 *      the newest one under it;
 *   3. the permissions asked are stream permissions, each on a data stream
 *      the group's invite to the patient offered (never a `:_cmc:*` stream)
 *      at a level not above the offered one. The accepted set may be
 *      narrower than the offer: the grant on the patient core is the real
 *      bound, and its `forbidden` answer maps to the same id;
 *   4. `expireAfter` within the per-core bounds (default when absent).
 * The write-time hook adds the per-membership budgets and the in-flight
 * lock per (membership, relationship) (memberMintRegistry.ts), and hands
 * what it resolved to the handler, which then does not resolve it again.
 *
 * The mint itself (`handleMemberAccess`), through the grant endpoint, under
 * one timeout overall for all its peer calls (one in the common case: the
 * create for a first ask, the read by id for a reuse; a stale child, the
 * name-only retry and the duplicate-name path below each add one or two
 * reads, lists, deletes or creates, all under the same deadline):
 *   - idempotency keyed by the ledger record of (membership, relationship),
 *     never by name: the recorded child is read BY ID through the grant;
 *     live with the permissions asked, not about to expire and not outliving
 *     the membership, it is reused and its token re-read; otherwise it is
 *     deleted and a new one minted;
 *     gone (deleted by the patient, or expired), a new one is minted;
 *   - the record names the grant that made its child (`grantKey`). A child
 *     of a former grant of the relationship (the patient accepted again
 *     since) is not read through the current one (it would answer 404 for a
 *     live child): a new one is minted. When the deterministic name is still
 *     held by an access the current grant does not list (that former child),
 *     the old record is kept as `residual` / `grant-replaced` at a random id
 *     and the new child is named `<name>-<first 8 characters of the grant
 *     key>`;
 *   - `accesses.create` with `clientData.cmc = { role: 'member-child',
 *     member }`, which the patient core completes from the grant. A patient
 *     core of an older release refuses any `clientData.cmc` with
 *     `cmc-clientdata-cmc-forbidden`: when `allowNameOnly` is set the mint
 *     is retried once without the stamp and reported `name-only`; any other
 *     refusal is a failure (a bug on this side must never degrade silently);
 *   - the ledger record is written BEFORE the token is returned, then the
 *     membership is re-read: gone meanwhile (a sweep ran), the child is
 *     deleted and the trigger fails.
 * A duplicate-name refusal from the patient core is never answered by
 * deleting a LIVE access of that name: through the grant every member's
 * children are visible and deletable. An expired one of that name is deleted
 * and the create tried once more; one the grant does not list leads to the
 * fallback name above; a live listed one is reported.
 *
 * The success payload travels on the dispatch result only; the stored
 * trigger gets `memberAccess` without the token, `member` and
 * `relationshipAccessId`. A peer failure detail is at most `{ peerErrorId,
 * httpStatus, retryAfterMs }` (the last for a 408 / 429, or a 5xx, that sent
 * a Retry-After), or `{ reason: 'refused', kind, host }` for a destination
 * this core may not call: no peer body is ever persisted on a stream every
 * member can read. The mint is never retried from the queue (a token minted on a retry
 * would reach nobody): the handler refuses to run with a retry context.
 */

import * as C from './constants.ts';
import * as outbound from './outbound.ts';
import { deletePeerAccess } from './peerAccessDelete.ts';
import { accessBaseId } from 'business/src/accesses/refs.ts';
import * as slugMod from './slug.ts';
import * as relationshipKey from './relationshipKey.ts';
import * as ledger from './memberLedger.ts';
import * as relationshipRecord from './relationshipRecord.ts';
import { coveredScopesOf } from './accessesUpdateHook.ts';
import { CmcErrorIds } from './errorIds.ts';
import { peerEndpointOf } from './peerEndpoints.ts';
import * as peerHostGate from './peerHostGate.ts';
import { createHash } from 'node:crypto';
import { levelCapabilityExcess } from 'business/src/accesses/permissionSet.ts';
import type { PermissionLevel } from 'business/src/types/public.ts';
import type { CmcAccessLike, CmcLogger, MallLike, OutboundDeps, RetryContext } from './_types.ts';
import type { StoredLedgerRecord } from './memberLedger.ts';

/**
 * True when a permission streamId resolves to a store root (`*`, or the local
 * store-prefix alias `:local:` which the permission walk treats as `*`): a
 * member child must name concrete data streams only.
 */
function resolvesToStoreRoot (streamId: unknown): boolean {
  if (streamId === '*') return true;
  const canonical = C.canonicalLocalStreamId(streamId);
  return canonical === '*' || canonical === '';
}

type Identity = { username: string; host: string };
type StreamPermissionLike = { streamId: string; level: string };

/** Per-core settings of the mint (`cmc:memberAccess:*`). */
type MemberAccessOptions = {
  defaultTtl: number;
  minTtl: number;
  maxTtl: number;
  allowNameOnly: boolean;
};

function memberAccessOptionsFromConfig (config: { get: (key: string) => unknown }): MemberAccessOptions {
  const d = C.MEMBER_ACCESS_CONFIG_DEFAULTS;
  const num = (key: keyof typeof d): number => {
    const v = config.get('cmc:memberAccess:' + key);
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : (d[key] as number);
  };
  const allow = config.get('cmc:memberAccess:allowNameOnly');
  const minTtl = num('minTtl');
  const maxTtl = Math.max(num('maxTtl'), minTtl);
  // A default outside the bounds would refuse every ask that sets no lifetime.
  const defaultTtl = Math.min(Math.max(num('defaultTtl'), minTtl), maxTtl);
  return {
    defaultTtl,
    minTtl,
    maxTtl,
    allowNameOnly: typeof allow === 'boolean' ? allow : d.allowNameOnly,
  };
}

type MintContent = {
  counterparty?: Identity;
  scopeStreamId?: string;
  permissions?: StreamPermissionLike[];
  expireAfter?: number;
};

/** What the gate resolved, handed to the mint. */
type MintTarget = {
  membershipAccess: CmcAccessLike;
  member: Identity;
  scopeStreamId: string;
  relationshipAccess: CmcAccessLike;
  grantApiEndpoint: string;
  grantDelegable: boolean;
  permissions: StreamPermissionLike[];
  expireAfter: number;
};

type GateFailure = { ok: false; reason: string; detail?: Record<string, unknown> };
type GateResult = { ok: true; target: MintTarget } | GateFailure;

type GateDeps = {
  mall: MallLike;
  options: MemberAccessOptions;
  logger?: CmcLogger;
  now?: () => number;
  // Told of the relationship record the gate marks `ended` (a stale one).
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
};

/** Seconds the membership still lives, or null when it carries no expiry. */
function membershipRemaining (membershipAccess: CmcAccessLike, now: number): number | null {
  const expires = membershipAccess.expires;
  if (typeof expires !== 'number') return null;
  return Math.floor(expires - now);
}

function isUnder (scope: string, root: string): boolean {
  return scope === root || scope.startsWith(root + ':');
}

/** The scope stream a trigger was written on, or null. */
function triggerScopeOf (streamIds: unknown): string | null {
  if (!Array.isArray(streamIds)) return null;
  for (const id of streamIds) {
    if (typeof id === 'string' && C.isUserCreatableStreamId(id)) return id;
  }
  return null;
}

/**
 * The gate (steps 1 to 4 above). `membershipAccess` is the stored access
 * that wrote the trigger (the hook reads it off the request, the handler
 * off storage by the writing access's id, else the trigger's `createdBy`).
 */
async function resolveMintTarget (params: {
  userId: string;
  membershipAccess: CmcAccessLike | null | undefined;
  triggerStreamIds: unknown;
  content: MintContent | null | undefined;
  deps: GateDeps;
}): Promise<GateResult> {
  const { userId, membershipAccess, triggerStreamIds, deps } = params;
  const content = params.content ?? {};
  const cmc = membershipAccess?.clientData?.cmc;
  // 1. A membership access, nothing else.
  if (membershipAccess == null || cmc?.role !== C.ROLE_MEMBER || typeof membershipAccess.id !== 'string') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_NOT_MEMBER };
  }
  const member = cmc.counterparty;
  if (typeof member?.username !== 'string' || typeof member?.host !== 'string') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_NOT_MEMBER, detail: { reason: 'membership-identity-missing' } };
  }

  // 2. Scope and relationship.
  const triggerScope = triggerScopeOf(triggerStreamIds);
  if (triggerScope == null) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_SCOPE_OUTSIDE_MEMBERSHIP, detail: { reason: 'not-on-a-scope-stream' } };
  }
  const askedScope = typeof content.scopeStreamId === 'string' ? content.scopeStreamId : null;
  if (askedScope != null && !isUnder(askedScope, triggerScope)) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_SCOPE_OUTSIDE_MEMBERSHIP, detail: { scopeStreamId: askedScope, triggerStreamId: triggerScope } };
  }
  const patient = content.counterparty;
  if (typeof patient?.username !== 'string' || typeof patient?.host !== 'string') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND, detail: { reason: 'counterparty-missing' } };
  }
  let patientHostSlug: string;
  try {
    patientHostSlug = slugMod.slugifyHost(patient.host);
  } catch (_e) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND, detail: { reason: 'counterparty-host-invalid' } };
  }
  // Usernames are compared lowercased, as the relationship record keys them:
  // a case variant must find the relationship (and so never reach the
  // self-heal below with the id of a live record).
  const patientUsername = patient.username.toLowerCase();
  const all = await deps.mall.accesses.get(userId, {});
  const candidates = (Array.isArray(all) ? all : []).filter((a) => {
    const c = a?.clientData?.cmc;
    if (c?.role !== C.ROLE_COUNTERPARTY) return false;
    const cp = c.counterparty;
    if (typeof cp?.username !== 'string' || cp.username.toLowerCase() !== patientUsername || typeof cp.host !== 'string') return false;
    try { if (slugMod.slugifyHost(cp.host) !== patientHostSlug) return false; } catch (_e) { return false; }
    const scope = relationshipKey.scopeOfAccess(a);
    if (scope == null) return false;
    return askedScope != null ? scope === askedScope : isUnder(scope, triggerScope);
  });
  if (candidates.length === 0) {
    // No relationship with this patient under the scope: a record still
    // `live` there is stale (a teardown whose end was not recorded), marked
    // `ended` now. Best-effort.
    await relationshipRecord.endRecord({
      userId,
      scopeStreamId: askedScope ?? triggerScope,
      counterparty: { username: patientUsername, host: patient.host },
      endedBy: 'unknown',
      deps: { mall: deps.mall, logger: deps.logger, now: deps.now, notifyEventChanged: deps.notifyEventChanged },
    });
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND, detail: { scopeStreamId: askedScope ?? triggerScope } };
  }
  // A relationship whose handshake completed (it knows the grant). Without a
  // scope asked, the default is the trigger stream's own relationship, as
  // documented; only when there is none, the newest one under it.
  const withEndpoint = candidates.filter((a) => typeof peerEndpointOf(a, 'counterparty') === 'string');
  if (withEndpoint.length === 0) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND, detail: { reason: 'handshake-incomplete', relationshipAccessId: candidates[0].id } };
  }
  const onTrigger = askedScope == null ? withEndpoint.filter((a) => relationshipKey.scopeOfAccess(a) === triggerScope) : [];
  const pool = onTrigger.length > 0 ? onTrigger : withEndpoint;
  pool.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  const relationshipAccess = pool[0];
  const relCmc = relationshipAccess.clientData!.cmc!;
  const grantApiEndpoint = peerEndpointOf(relationshipAccess, 'counterparty') as string;
  const scopeStreamId = relationshipKey.scopeOfAccess(relationshipAccess) as string;

  // 3. The bound: what the group offered the patient.
  const offer = await readOffer(deps.mall, userId, [relCmc.inviteEventId, relCmc.offerEventId]);
  if (offer == null) {
    // The invite the relationship descends from is gone (deleted on the
    // team stream): no bound can be read, the group invites the patient again.
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND, detail: { reason: 'offer-not-found', relationshipAccessId: relationshipAccess.id } };
  }
  const bound = offeredDataPermissions(offer);
  const grantDelegable = (offer.request as { accessType?: unknown } | undefined)?.accessType === 'app';
  const permissions: StreamPermissionLike[] = Array.isArray(content.permissions) && content.permissions.length > 0
    ? content.permissions
    : defaultMemberPermissions(bound);
  if (permissions.length === 0) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { reason: 'offer-has-no-data-stream' } };
  }
  for (const p of permissions) {
    // Named data streams only: `*` would reach the patient's `:_cmc:` tree
    // (the inbox holds the patient's other grant tokens) and the channel
    // streams are never delegated. `resolvesToStoreRoot` also rejects the
    // store-prefix alias of the root (`:local:`), which the permission walk
    // treats as `*`.
    if (typeof p?.streamId !== 'string' || typeof p?.level !== 'string' ||
        p.streamId === '*' || resolvesToStoreRoot(p.streamId) || C.isCmcStreamId(p.streamId)) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { streamId: (p as { streamId?: unknown })?.streamId } };
    }
    const offered = bound.find((o) => o.streamId === p.streamId);
    if (offered == null || levelCapabilityExcess(p.level as PermissionLevel, offered.level as PermissionLevel).length > 0) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { streamId: p.streamId, level: p.level } };
    }
  }

  // 4. Lifetime: within the per-core bounds, and never beyond the
  // membership's own expiry (a child must not outlive the membership).
  let expireAfter = typeof content.expireAfter === 'number' ? content.expireAfter : deps.options.defaultTtl;
  if (!(expireAfter >= deps.options.minTtl && expireAfter <= deps.options.maxTtl)) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_EXPIRY_OUT_OF_RANGE, detail: { expireAfter, minTtl: deps.options.minTtl, maxTtl: deps.options.maxTtl } };
  }
  const remaining = membershipRemaining(membershipAccess, (deps.now ?? (() => Date.now() / 1000))());
  if (remaining != null) {
    if (remaining < deps.options.minTtl) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_EXPIRY_OUT_OF_RANGE, detail: { expireAfter, membershipRemaining: Math.max(0, remaining), minTtl: deps.options.minTtl } };
    }
    expireAfter = Math.min(expireAfter, remaining);
  }

  return {
    ok: true,
    target: {
      membershipAccess,
      member: { username: member.username, host: member.host },
      scopeStreamId,
      relationshipAccess,
      grantApiEndpoint,
      grantDelegable,
      permissions: permissions.map((p) => ({ streamId: p.streamId, level: p.level })),
      expireAfter,
    },
  };
}

type OfferContent = { request?: { permissions?: unknown; accessType?: unknown } };

/** The group's own invite to the patient, by the ids the relationship access carries. */
async function readOffer (mall: MallLike, userId: string, ids: unknown[]): Promise<OfferContent | null> {
  if (mall.events?.getOne == null) return null;
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) continue;
    try {
      const ev = await mall.events.getOne(userId, id);
      if (ev != null && ev.type === C.ET_REQUEST && ev.content != null && typeof ev.content === 'object') {
        return ev.content as OfferContent;
      }
    } catch (_e) { /* next id */ }
  }
  return null;
}

/**
 * The child's permissions when the member asks for none: each offered stream
 * at `read` where the offer reads it, at `create-only` where it only offers
 * `create-only`, and not at all where it offers nothing (`none`).
 */
function defaultMemberPermissions (bound: StreamPermissionLike[]): StreamPermissionLike[] {
  const out: StreamPermissionLike[] = [];
  for (const p of bound) {
    const offered = p.level as PermissionLevel;
    if (levelCapabilityExcess('read', offered).length === 0) out.push({ streamId: p.streamId, level: 'read' });
    else if (levelCapabilityExcess('create-only', offered).length === 0) out.push({ streamId: p.streamId, level: 'create-only' });
  }
  return out;
}

/** The offer's stream permissions outside the `:_cmc:` namespace. */
function offeredDataPermissions (offer: OfferContent): StreamPermissionLike[] {
  const perms = offer.request?.permissions;
  if (!Array.isArray(perms)) return [];
  const out: StreamPermissionLike[] = [];
  for (const p of perms) {
    if (p == null || typeof p !== 'object') continue;
    const { streamId, level } = p as { streamId?: unknown; level?: unknown };
    if (typeof streamId !== 'string' || typeof level !== 'string' ||
        streamId === '*' || resolvesToStoreRoot(streamId) || C.isCmcStreamId(streamId)) continue;
    out.push({ streamId, level });
  }
  return out;
}

// ---------------------------------------------------------------- the mint

/** The server-derived child name: collision-free across groups, teams and re-minted memberships. */
function childNameFor (member: Identity, membershipAccessId: string, relationshipAccessId: string): string {
  const hash = createHash('sha1').update(membershipAccessId + ':' + relationshipAccessId).digest('hex').slice(0, 12);
  return 'cmc-member--' + slugMod.counterpartySlug(member) + '--' + hash;
}

/** The child's own endpoint: the patient core's base with the child's token. */
function childApiEndpoint (grantApiEndpoint: string, token: string): string {
  const { base } = outbound.parseApiEndpoint(grantApiEndpoint);
  const u = new URL(base);
  u.username = token;
  return u.toString();
}

type PeerAccess = { id?: string; token?: string; name?: string; expires?: number | null; permissions?: StreamPermissionLike[]; clientData?: Record<string, unknown> };

function peerErrorIdOf (body: unknown): string | undefined {
  const err = (body as { error?: { id?: unknown; data?: { id?: unknown } } } | null | undefined)?.error;
  const inner = err?.data?.id;
  if (typeof inner === 'string') return inner;
  return typeof err?.id === 'string' ? err.id : undefined;
}

/** The success payload, returned once, and what the trigger records. */
type MemberAccessPayload = {
  apiEndpoint: string;
  accessId: string;
  name: string;
  expires: number;
  attribution: string;
};

type MemberAccessResult =
  | {
    ok: true;
    response: MemberAccessPayload;
    memberAccess: { accessId: string; name: string; expires: number; attribution: string };
    member: Identity;
    relationshipAccessId: string;
    // A new child, or the recorded one handed back (the mint budget is
    // given back for a reuse).
    mintOutcome: 'minted' | 'reused';
  }
  | { ok: false; reason: string; detail?: Record<string, unknown> };

/**
 * The mint budget of a request the gate admitted without a mint token (a
 * probable reuse): `ensure` takes one before anything is minted or deleted.
 */
type MintBudgetHandle = {
  ensure: () => Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }>;
};

type HandlerDeps = OutboundDeps & {
  mall: MallLike;
  memberAccess: MemberAccessOptions;
  retryContext?: RetryContext;
  // The writing access on a live dispatch (its id names the membership).
  triggerAccess?: { id?: string };
  // What the write-time gate resolved for this trigger, so the accesses of
  // the account are not loaded a second time. Used only when it names the
  // membership that wrote the trigger.
  target?: MintTarget;
  mintBudget?: MintBudgetHandle;
  now?: () => number;
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
};

function accessIdOf (createdBy: unknown): string | null {
  if (typeof createdBy !== 'string' || createdBy.length === 0) return null;
  const sep = createdBy.indexOf(' ');
  return sep === -1 ? createdBy : createdBy.slice(0, sep);
}

async function findAccessById (mall: MallLike, userId: string, accessId: string): Promise<CmcAccessLike | null> {
  if (mall.accesses.getOne != null) return await mall.accesses.getOne(userId, { id: accessId });
  const list = await mall.accesses.get(userId, {});
  return (Array.isArray(list) ? list : []).find((a) => a?.id === accessId) ?? null;
}

/**
 * True when the child as stored carries exactly the permissions asked: same
 * stream ids, same levels. The patient core may have appended `none`
 * carve-outs of the grant (entries that grant nothing); those are ignored.
 * A child with more than asked is not reused: a member asking `read` must
 * not get back the `contribute` child of an earlier session.
 */
function childCarries (child: PeerAccess, permissions: StreamPermissionLike[]): boolean {
  const have = new Set((child.permissions ?? [])
    .filter((p) => p?.level !== 'none' && typeof p?.streamId === 'string')
    .map((p) => p.streamId + '|' + p.level));
  const want = new Set(permissions.map((p) => p.streamId + '|' + p.level));
  if (have.size !== want.size) return false;
  for (const k of want) if (!have.has(k)) return false;
  return true;
}

/**
 * The grant's access id as the patient core stamped it on the child
 * (`clientData.cmc.viaAccessId`), or null (a `name-only` child, an older core).
 */
function viaAccessIdOf (child: PeerAccess | null | undefined): string | null {
  const v = (child?.clientData as { cmc?: { viaAccessId?: unknown } } | undefined)?.cmc?.viaAccessId;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Whether a peer's answer to a DELETE means the child is gone (2xx or 404). */
function deletedOrGone (r: outbound.DeliverResult): boolean {
  return r.ok || (r.reason === 'http-4xx' && r.status === 404);
}

const REUSE_MIN_REMAINING_S = 300;

async function handleMemberAccess (params: {
  userId: string;
  triggerEvent: { id?: string; type: string; content: Record<string, unknown>; streamIds?: string[]; createdBy?: string };
  selfIdentity: Identity;
  deps: HandlerDeps;
}): Promise<MemberAccessResult> {
  const { userId, triggerEvent, deps } = params;
  const { mall } = deps;
  const now = deps.now ?? (() => Date.now() / 1000);

  if (triggerEvent.type !== C.ET_MEMBER_ACCESS) {
    return { ok: false, reason: CmcErrorIds.HANDLER_WRONG_TYPE, detail: { type: triggerEvent.type } };
  }
  // Never from the retry queue: the token would reach nobody.
  if (deps.retryContext != null) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_NOT_RETRYABLE };
  }

  // The membership that wrote the trigger, as stored.
  const membershipAccessId = (typeof deps.triggerAccess?.id === 'string' && deps.triggerAccess.id.length > 0)
    ? deps.triggerAccess.id
    : accessIdOf(triggerEvent.createdBy);
  let t: MintTarget;
  if (deps.target != null && membershipAccessId != null && deps.target.membershipAccess?.id === membershipAccessId) {
    t = deps.target;
  } else {
    const membershipAccess = membershipAccessId == null ? null : await findAccessById(mall, userId, membershipAccessId);
    const gate = await resolveMintTarget({
      userId,
      membershipAccess,
      triggerStreamIds: triggerEvent.streamIds,
      content: triggerEvent.content as MintContent,
      deps: { mall, options: deps.memberAccess, logger: deps.logger, now, notifyEventChanged: deps.notifyEventChanged },
    });
    if (!gate.ok) return gate;
    t = gate.target;
  }
  const relationshipAccessId = t.relationshipAccess.id;
  const member = t.member;
  // The member's platform and the patient's, before the patient core is called.
  for (const host of [member.host, t.relationshipAccess.clientData?.cmc?.counterparty?.host]) {
    const notAllowed = peerHostGate.peerHostFailure(deps, host, { userId, stage: 'relationship', direction: 'outbound' });
    if (notAllowed != null) return notAllowed;
  }
  if (!t.grantDelegable) {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_GRANT_NOT_DELEGABLE, detail: { relationshipAccessId } };
  }

  // One timeout overall for every peer call of this ask.
  const timeoutMs = deps.timeoutMs ?? outbound.DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const peerDeps = (): OutboundDeps => ({
    fetch: deps.fetch,
    logger: deps.logger,
    peerPolicy: deps.peerPolicy,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });
  const peerFailure = (r: outbound.DeliverResult): MemberAccessResult => {
    if (r.ok) throw new Error('not a failure');
    if (r.reason === 'http-4xx') {
      const peerErrorId = peerErrorIdOf(r.body);
      // The grant on the patient core is the real bound of the permissions.
      if (r.status === 403 && peerErrorId === 'forbidden') {
        return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET, detail: { peerErrorId, httpStatus: r.status } };
      }
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { peerErrorId, httpStatus: r.status } };
    }
    // A destination this core may not call: a policy refusal, not an outage.
    // Kind and host carry no secret.
    if (r.reason === 'refused') {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE, detail: { reason: 'refused', kind: r.kind, host: r.host } };
    }
    // Unreachable: the status when there was one, and the Retry-After of a
    // 408 / 429 or a 5xx, nothing else (no body, no message: the detail lands on a
    // stream every member can read).
    const retryAfterMs = outbound.retryAfterOf(r);
    return {
      ok: false,
      reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE,
      detail: {
        ...(r.status > 0 ? { httpStatus: r.status } : {}),
        ...(retryAfterMs != null ? { retryAfterMs } : {}),
      },
    };
  };
  const unreachable = (): MemberAccessResult => ({ ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_UNREACHABLE, detail: {} });
  const ledgerDeps = { mall, logger: deps.logger, now };
  const deleteChild = async (childAccessId: string): Promise<outbound.DeliverResult> => {
    try {
      return await deletePeerAccess({ apiEndpoint: t.grantApiEndpoint, accessId: childAccessId, deps: peerDeps });
    } catch (_e) {
      return { ok: false, reason: 'network', status: 0, error: 'request failed' };
    }
  };

  // The access named `name` among those the grant manages: an expired one
  // (its id), a live one, or none listed (the name is held by an access this
  // grant does not manage); null when the list could not be read.
  type Namesake = { kind: 'expired'; id: string } | { kind: 'live' } | { kind: 'not-listed' };
  const namesakeOf = async (name: string): Promise<Namesake | null> => {
    let r: outbound.DeliverResult;
    try {
      r = await outbound.requestPeer({ apiEndpoint: t.grantApiEndpoint, method: 'GET', path: 'accesses?includeExpired=true', deps: peerDeps() });
    } catch (_e) {
      return null;
    }
    if (!r.ok) return null;
    const list = (r.body as { accesses?: PeerAccess[] } | null)?.accesses;
    if (!Array.isArray(list)) return null;
    const found = list.find((a) => a?.name === name);
    if (found == null) return { kind: 'not-listed' };
    return typeof found.id === 'string' && typeof found.expires === 'number' && found.expires < now()
      ? { kind: 'expired', id: found.id }
      : { kind: 'live' };
  };

  // A request admitted without a mint token takes one before anything is
  // minted or deleted; refused, the trigger fails and the recorded child is
  // left as it is. The wait is `retryAfterMs`, as for an unreachable patient
  // core on the same trigger.
  const mintAllowed = async (): Promise<MemberAccessResult | null> => {
    if (deps.mintBudget == null) return null;
    const r = await deps.mintBudget.ensure();
    return r.ok ? null : { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_RATE_LIMITED, detail: { retryAfterMs: r.retryAfterSeconds * 1000 } };
  };

  // (1) Idempotency: the pair's record, verified by id on the patient core.
  // `grantKey` names the grant this ask goes through; `previousGone` says the
  // record's child was proved gone during this ask (then a new child may
  // take its record without keeping a copy of it).
  const grantKey = ledger.grantKeyOf(t.grantApiEndpoint);
  const record: StoredLedgerRecord | null = await ledger.findRecord(ledgerDeps, userId, t.membershipAccess.id, relationshipAccessId);
  let previousGone = false;
  // A record made through a former grant of the relationship is not read by
  // id: the current grant cannot see that child, and a 404 would say nothing.
  if (record != null && record.state === 'live' && !ledger.isOfOtherGrant(record, grantKey)) {
    let read: outbound.DeliverResult;
    try {
      // By its base id: with a serial, the answer may be an earlier version.
      read = await outbound.requestPeer({ apiEndpoint: t.grantApiEndpoint, method: 'GET', path: 'accesses/' + encodeURIComponent(accessBaseId(record.childAccessId) ?? record.childAccessId), deps: peerDeps() });
    } catch (_e) {
      return unreachable();
    }
    if (read.ok) {
      const child = ((read.body as { access?: PeerAccess } | null)?.access) ?? null;
      const remaining = typeof child?.expires === 'number' ? child.expires - now() : Infinity;
      const membershipExpires = t.membershipAccess.expires;
      const withinMembership = typeof membershipExpires !== 'number' || (typeof child?.expires === 'number' && child.expires <= membershipExpires);
      if (child?.id != null && typeof child.token === 'string' && remaining > REUSE_MIN_REMAINING_S && withinMembership && childCarries(child, t.permissions)) {
        return await finish({ id: child.id, token: child.token, name: child.name ?? record.childName, expires: typeof child.expires === 'number' ? child.expires : record.expires, attribution: record.attribution, viaAccessId: viaAccessIdOf(child) ?? record.viaAccessId ?? null }, 'reused');
      }
      // Stale: about to expire, past the membership, or not the permissions
      // asked. Deleted, then re-minted; a child not known gone is never
      // minted over (the member may still hold its token, and the next name
      // would collide): the record stays live and the ask fails.
      if (child?.id != null) {
        const refused = await mintAllowed();
        if (refused != null) return refused;
        const del = await deleteChild(child.id);
        if (!deletedOrGone(del)) return peerFailure(del);
        await ledger.setState(ledgerDeps, userId, record.eventId, 'deleted', record.childAccessId);
        previousGone = true;
      }
    } else if (read.reason === 'http-4xx' && read.status === 404) {
      // A child this grant made, deleted by the patient or expired: absent,
      // and a new one is minted while the grant lasts. A record without a key
      // (written before it existed) stays undecided: the 404 may only mean
      // that another grant made the child; the mint below decides.
      if (record.grantKey === grantKey) {
        await ledger.setState(ledgerDeps, userId, record.eventId, 'absent', record.childAccessId);
        previousGone = true;
      }
    } else {
      return peerFailure(read);
    }
  }
  // The record names a child not known gone: a live one, a residual one, or
  // one recorded absent without the current grant's key (an absent verdict
  // reached through another grant, or by an earlier release, may be wrong),
  // in each case with its expiry still ahead for a settled one.
  const expiresAhead = record != null && typeof record.expires === 'number' && record.expires > now();
  const previousOpen = record != null && !previousGone && (
    record.state === 'live' ||
    (record.state === 'residual' && expiresAhead) ||
    (record.state === 'absent' && record.grantKey !== grantKey && expiresAhead));

  // (2) Mint. The deterministic name first, or straight the fallback name
  // when the pair's record already names a child of that name.
  const refused = await mintAllowed();
  if (refused != null) return refused;
  const baseName = childNameFor(member, t.membershipAccess.id, relationshipAccessId);
  const fallbackName = baseName + '-' + grantKey.slice(0, 8);
  let name = record?.childName === fallbackName ? fallbackName : baseName;
  // Set when the name was found held by an access this grant does not list.
  let nameHeldElsewhere = false;
  const body: Record<string, unknown> = {
    type: 'shared',
    name,
    permissions: t.permissions,
    expireAfter: t.expireAfter,
    clientData: { cmc: { role: C.ROLE_MEMBER_CHILD, member: { username: member.username, host: member.host } } },
  };
  let attribution = C.MEMBER_ATTRIBUTION_STAMPED;
  let created: outbound.DeliverResult;
  try {
    created = await outbound.requestPeer({ apiEndpoint: t.grantApiEndpoint, method: 'POST', path: 'accesses', body, deps: peerDeps() });
  } catch (_e) {
    return unreachable();
  }
  if (!created.ok && created.reason === 'http-4xx' && peerErrorIdOf(created.body) === CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN) {
    // An older patient core: it refuses every `clientData.cmc`. Exact
    // detection: a new core answers `cmc-member-stamp-invalid` to a bad
    // stamp, which is a failure here.
    if (!deps.memberAccess.allowNameOnly) {
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { peerErrorId: CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN, httpStatus: created.status } };
    }
    delete body.clientData;
    attribution = C.MEMBER_ATTRIBUTION_NAME_ONLY;
    try {
      created = await outbound.requestPeer({ apiEndpoint: t.grantApiEndpoint, method: 'POST', path: 'accesses', body, deps: peerDeps() });
    } catch (_e) {
      return unreachable();
    }
  }
  // The deterministic name is taken (409). Looked up through the grant:
  //   - an EXPIRED access of that name (its record settled and pruned, the
  //     child left on the patient core until deleted) opens nothing:
  //     deleted, then the mint is tried once more;
  //   - a LIVE one may be a child this core minted for the pair and recorded
  //     where this process did not look (the next ask scans): never deleted,
  //     the ask fails;
  //   - NONE listed: the name is held by an access this grant does not
  //     manage, a child made through a former grant of the relationship. It
  //     cannot be reached from here: the new child takes the fallback name,
  //     and the old one stays tracked (a copy of its record, residual).
  // One lookup per name, one fallback at most; a refusal after the expired
  // namesake was deleted is reported.
  const isNameTaken = (r: outbound.DeliverResult): boolean =>
    !r.ok && r.reason === 'http-4xx' && peerErrorIdOf(r.body) === 'item-already-exists';
  const createAs = async (childName: string): Promise<outbound.DeliverResult | null> => {
    body.name = childName;
    try {
      return await outbound.requestPeer({ apiEndpoint: t.grantApiEndpoint, method: 'POST', path: 'accesses', body, deps: peerDeps() });
    } catch (_e) {
      return null;
    }
  };
  for (let lookups = 0; lookups < 2 && isNameTaken(created); lookups++) {
    ledger.forgetScan(ledgerDeps, userId);
    const namesake = await namesakeOf(name);
    if (namesake?.kind === 'expired') {
      const del = await deleteChild(namesake.id);
      if (!deletedOrGone(del)) return peerFailure(del);
      const next = await createAs(name);
      if (next == null) return unreachable();
      created = next;
      break;
    }
    if (namesake?.kind !== 'not-listed' || name !== baseName) break;
    nameHeldElsewhere = true;
    name = fallbackName;
    const next = await createAs(name);
    if (next == null) return unreachable();
    created = next;
  }
  if (!created.ok) return peerFailure(created);
  const child = ((created.body as { access?: PeerAccess } | null)?.access) ?? null;
  if (child?.id == null || typeof child.token !== 'string') {
    return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_PEER_REJECTED, detail: { httpStatus: created.status } };
  }
  const expires = typeof child.expires === 'number' ? child.expires : now() + t.expireAfter;
  // The record's previous child, not known gone, is kept tracked when the
  // create does not prove it gone: the name was held elsewhere, or the child
  // was created under another name than the previous one's (a free name says
  // nothing about a child of another name).
  const keepPrevious = previousOpen && (nameHeldElsewhere || record!.childName !== name);
  return await finish({ id: child.id, token: child.token, name: child.name ?? name, expires, attribution, viaAccessId: viaAccessIdOf(child) }, 'minted', keepPrevious);

  /**
   * The ledger record first, then the membership re-read, then the token.
   */
  async function finish (reported: { id: string; token: string; name: string; expires: number; attribution: string; viaAccessId: string | null }, mintOutcome: 'minted' | 'reused', copyPrevious = false): Promise<MemberAccessResult> {
    // The record, before the token leaves. A record that cannot be written,
    // or whose pair was taken by another worker meanwhile (compare-and-set
    // on the child it names), means this child is untracked: deleted, and
    // the ask fails; the member asks again. A reuse whose record already
    // says exactly this (at the pair's id, with the current grant's key) is
    // not written again; a record without the key gets it (the read by id
    // through the current grant proved which grant made the child).
    // `copyPrevious`: the record's previous child is copied first, as
    // `residual` / `grant-replaced` (ledger.displace); a copy that cannot be
    // written leaves the new child untracked like a failed record write.
    // The child is recorded and named by its base id (the patient's core
    // reports one the patient updated as `<base>:<serial>`). A record an
    // earlier release wrote with a serial is written again, under the base.
    const child = { ...reported, id: accessBaseId(reported.id) ?? reported.id };
    let eventId: string | null = null;
    let writeError: unknown = null;
    const unchanged = mintOutcome === 'reused' && record != null && record.state === 'live' &&
      record.childAccessId === child.id && record.expires === child.expires && record.grantKey === grantKey &&
      record.eventId === ledger.pairEventIdOf(t.membershipAccess.id, relationshipAccessId);
    if (unchanged) {
      eventId = record.eventId;
    } else {
      try {
        if (copyPrevious && record != null) await ledger.displace(ledgerDeps, userId, record);
        eventId = await ledger.writeRecord(ledgerDeps, userId, {
          membershipAccessId: t.membershipAccess.id,
          member,
          relationshipAccessId,
          counterparty: { username: t.relationshipAccess.clientData!.cmc!.counterparty!.username as string, host: t.relationshipAccess.clientData!.cmc!.counterparty!.host as string },
          scopeStreamId: t.scopeStreamId,
          childAccessId: child.id,
          childName: child.name,
          expires: child.expires,
          attribution: child.attribution,
          grantKey,
          viaAccessId: child.viaAccessId,
          state: 'live',
          stateChangedAt: now(),
        }, record);
      } catch (err: unknown) {
        writeError = err;
      }
    }
    if (eventId == null) {
      const del = await deleteChild(child.id);
      if (!deletedOrGone(del)) {
        deps.logger?.error?.('cmc/handleMemberAccess: a minted child could not be recorded nor deleted; it lives until its expiry', {
          childAccessId: child.id, relationshipAccessId, error: writeError == null ? 'record taken by a concurrent mint' : String((writeError as Error)?.message || writeError),
        });
      }
      return writeError != null
        ? { ok: false, reason: CmcErrorIds.HANDLER_THREW, detail: {} }
        : { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_IN_FLIGHT, detail: {} };
    }
    // A sweep that ran meanwhile deleted the membership, or it expired, or an
    // update took the scope away: the child goes too.
    const still = await findAccessById(mall, userId, t.membershipAccess.id);
    const gone = still == null ||
      (typeof still.expires === 'number' && still.expires < now()) ||
      (Array.isArray(still.permissions) && !coveredScopesOf(still).some((s) => t.scopeStreamId === s || t.scopeStreamId.startsWith(s + ':')));
    if (gone) {
      const del = await deleteChild(child.id);
      if (deletedOrGone(del)) {
        await ledger.setState(ledgerDeps, userId, eventId, 'deleted', child.id);
      } else {
        // Left residual so the periodic pass re-sweeps it: a live record
        // outside its membership's coverage is revisited by nothing else.
        await ledger.setState(ledgerDeps, userId, eventId, 'residual', child.id);
        deps.logger?.warn?.('cmc/handleMemberAccess: the membership ended during the mint and the child could not be deleted; left residual for the periodic pass', {
          childAccessId: child.id,
        });
      }
      return { ok: false, reason: CmcErrorIds.MEMBER_ACCESS_MEMBERSHIP_GONE, detail: {} };
    }
    return {
      ok: true,
      response: { apiEndpoint: childApiEndpoint(t.grantApiEndpoint, child.token), accessId: child.id, name: child.name, expires: child.expires, attribution: child.attribution },
      memberAccess: { accessId: child.id, name: child.name, expires: child.expires, attribution: child.attribution },
      member,
      relationshipAccessId,
      mintOutcome,
    };
  }
}

export {
  handleMemberAccess,
  resolveMintTarget,
  memberAccessOptionsFromConfig,
  childNameFor,
  childApiEndpoint,
  triggerScopeOf,
};
export type { MemberAccessOptions, MintTarget, MemberAccessPayload, MemberAccessResult, MintBudgetHandle };
