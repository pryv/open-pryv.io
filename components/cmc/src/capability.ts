/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcAccessLike as AccessRow, MallLike } from './_types.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: capability access mint, state changes and GC.
 *
 * When a `consent/request-cmc` is written with `capabilityRequested: true`, the
 * plugin creates a `shared` access scoped to two real per-capability
 * streams under `:_cmc:_internal:`:
 *
 *   :_cmc:_internal:offer:<capId>     read: bears the request event
 *   :_cmc:_internal:responses:<capId> create-only: takes the accepts / refusals
 *
 * The access's apiEndpoint becomes the capability URL. State is tracked on
 * the access (see CapabilityMode). Nothing is garbage-collected
 * automatically; `gcCapability` is an operator-driven helper.
 *
 * Pure orchestration module: takes mall + id-gen + clock via deps so tests
 * can inject fakes. Issues no HTTP calls (that's the job of outbound.ts).
 */

const crypto = require('node:crypto');
const { randomBytes } = crypto;
const C = require('./constants.ts');
const slug = require('./slug.ts');
const { createUnderReservedParent }: typeof import('./reservedParents.ts') = require('./reservedParents.ts');
const { CmcErrorIds } = require('./errorIds.ts');

/**
 * Capability semantics chosen at mint time.
 *
 *   'single-use': the first accept closes the link. Re-clicks return
 *                  `cmc-capability-consumed` (state-flip detected by the
 *                  responses-stream write-hook). A refusal does not close
 *                  it: the subject may still accept later. The requester
 *                  withdraws it before any accept with
 *                  `consent/invalidate-link-cmc` (state 'invalidated').
 *                  This is the default.
 *
 *   'open-link':  multiple accepts allowed until the requester
 *                  explicitly invalidates the link (open-link
 *                  writes do NOT transition state to
 *                  'consumed' on accept; invalidation transitions to
 *                  'invalidated'). Use case: a doctor publishing a
 *                  multi-patient study invite.
 *
 * Already-established relationships (data-grants + back-channels)
 * are UNTOUCHED by capability state changes: only the join channel
 * is affected. Per-relationship revocation uses `consent/revoke-cmc`.
 */
type CapabilityMode = 'single-use' | 'open-link';
type CapabilityState = 'open' | 'consumed' | 'invalidated';

type MintDeps = {
  mall: MallLike;
  idGen?: () => string;
  now?: () => number;       // unix seconds
  serviceUrlBase?: string;  // for synthesizing apiEndpoint when access.apiEndpoint isn't set
};

type RequestEventLike = {
  id?: string;
  type: string;       // 'consent/request-cmc'
  content: Record<string, unknown> & { capability?: { mode?: string } };
  streamIds?: string[];
};

type MintResult = {
  capabilityId: string;
  offerStreamId: string;
  responsesStreamId: string;
  capabilityUrl: string;
  // null: the capability access has no expiry (open-link only).
  expiresAt: number | null;
  accessId: string;
};

/**
 * Default capability TTL: 7 days.
 */
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Bounds for caller-supplied per-invite TTLs (via
 * `consent/request-cmc` `content.request.expiresAt`: the absolute
 * unix-seconds timestamp at which the capability access should expire).
 * Out-of-range values are rejected at mint time by the
 * `capabilityMintHook` with `cmc-capability-ttl-out-of-range`. The
 * `DEFAULT_TTL_SECONDS` continues to apply when no `expiresAt` is
 * provided.
 *
 * `MIN_TTL_SECONDS` applies to both modes. `MAX_TTL_SECONDS` is the upper
 * bound for `single-use` capabilities only: `open-link` capabilities have
 * no upper bound (a public link is ended by invalidation, not by time), and
 * may be minted without expiry. See `maxTtlSecondsFor`.
 */
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Upper TTL bound for a capability mode, or null when the mode has none.
 */
function maxTtlSecondsFor (mode: CapabilityMode): number | null {
  return mode === 'open-link' ? null : MAX_TTL_SECONDS;
}

function defaultIdGen (): string {
  // URL-safe, CSPRNG-backed: 22 characters that may hold `-` and `_`, the
  // same shape as the id the events method passes via deps.idGen. A caller
  // whose ids must match another id pattern passes its own idGen.
  return randomBytes(16).toString('base64url');
}

function defaultNow (): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Mint a capability access for the given `consent/request-cmc` trigger.
 *
 * Side effects (all via deps.mall):
 *   1. streams.create offer + responses streams under :_cmc:_internal:
 *   2. events.create the request event into the offer stream (read-side payload)
 *   3. accesses.create a shared access with read/create-only on the two streams
 *
 * Returns the new capability handles. This function does NOT update the
 * trigger event itself: the caller (capabilityMintHook.ts) stamps them on the
 * trigger's content (capabilityUrl, capabilityExpiresAt, capabilityAccessId,
 * capabilityId, status `pending`) before the trigger is stored.
 */
async function mintCapability (params: {
  userId: string;
  triggerEvent: RequestEventLike;
  // undefined: DEFAULT_TTL_SECONDS. null: no expiry (open-link only).
  ttlSeconds?: number | null;
  // Capability mode (default 'single-use' for back-compat). Read from
  // `triggerEvent.content.capability.mode` when present; explicit
  // `params.mode` wins. See type doc above.
  mode?: CapabilityMode;
  deps: MintDeps;
  // Required: the requester's CANONICAL identity, stamped on the offer
  // event content (`requesterUsername`, `requesterHost`) over anything the
  // trigger carried. The accepter verifies it against the capability URL;
  // the host is the canonical one (in subdomain-style deployments, e.g.
  // https://<username>.pryv.me/, the URL's host bakes the username in and
  // would give a different slug on each side). From the mint hook's
  // `selfIdentityFor`.
  requesterIdentity: { username: string; host: string };
  // The offer's origin stream when the trigger is on no `:_cmc:apps:*`
  // stream: the mint hook passes `:_cmc:apps:<requesterMeta.appId>` for a
  // request the account's personal token wrote there (see
  // capabilityMintHook.ts). A trigger on an app-scope stream ignores it.
  originStreamId?: string;
}): Promise<MintResult> {
  const { userId, triggerEvent, deps } = params;
  const requesterIdentity = params.requesterIdentity;
  if (requesterIdentity == null || typeof requesterIdentity.username !== 'string' || requesterIdentity.username.length === 0 ||
      typeof requesterIdentity.host !== 'string' || requesterIdentity.host.length === 0) {
    const err: Error & { id?: string } = new Error('cmc/capability: the requester identity is required to mint an offer');
    err.id = CmcErrorIds.MINT_IDENTITY_UNAVAILABLE;
    throw err;
  }
  // `??` would turn an explicit null (no expiry) into the default.
  const ttlSeconds = params.ttlSeconds === undefined ? DEFAULT_TTL_SECONDS : params.ttlSeconds;
  const triggerCapability = triggerEvent?.content?.capability ?? {};
  const mode: CapabilityMode = (params.mode ??
    (triggerCapability.mode === 'open-link' ? 'open-link' : 'single-use'));
  const idGen = deps.idGen ?? defaultIdGen;
  const now = deps.now ?? defaultNow;

  if (ttlSeconds === null && mode !== 'open-link') {
    throw new Error('cmc/capability: no-expiry capability requires open-link mode');
  }

  if (triggerEvent == null || typeof triggerEvent.type !== 'string') {
    throw new Error('cmc/capability: triggerEvent must carry a type');
  }
  if (triggerEvent.type !== C.ET_REQUEST) {
    throw new Error(
      'cmc/capability: triggerEvent.type must be ' + C.ET_REQUEST + ', got ' + triggerEvent.type
    );
  }

  const capabilityId = idGen();
  const expiresAt = ttlSeconds === null ? null : now() + ttlSeconds;
  const offerStreamId = C.offerStreamIdFor(capabilityId);
  const responsesStreamId = C.responsesStreamIdFor(capabilityId);

  // 1. Per-capability streams (under :_cmc:_internal:). A missing
  // `:_cmc:_internal` is recreated and the create tried once more.
  await createUnderReservedParent(deps, userId, {
    id: offerStreamId,
    parentId: C.NS_INTERNAL,
    name: 'CMC capability offer ' + capabilityId,
    clientData: { cmc: { kind: 'capability-offer', capabilityId } },
  });
  await createUnderReservedParent(deps, userId, {
    id: responsesStreamId,
    parentId: C.NS_INTERNAL,
    name: 'CMC capability responses ' + capabilityId,
    clientData: { cmc: { kind: 'capability-responses', capabilityId } },
  });

  // 2. Pre-populate the offer stream with the request event so the
  // recipient can read it via the capability connection.
  // We strip fields the recipient shouldn't see (capabilityRequested
  // is the requester's intent flag, not part of the offer).
  // We STAMP capabilityId on the offer so the accepter can recover
  // it for the responses-stream-id computation: without this, the
  // accepter has the capabilityUrl (which carries only the token) but
  // not the capId, and can't build :_cmc:_internal:responses:<capId>
  // to POST the accept response into.
  const offerContent: Record<string, unknown> = { ...(triggerEvent.content || {}) };
  delete offerContent.capabilityRequested;
  delete offerContent.capabilityUrl;
  delete offerContent.capabilityExpiresAt;
  delete offerContent.capabilityAccessId;
  delete offerContent.status;
  delete offerContent.failure;
  offerContent.capabilityId = capabilityId;
  // Stamp the requester's app-scope stream-id, preserving per-request
  // scoping (e.g. :_cmc:apps:my-app:study-1 vs bare :_cmc:apps:my-app):
  // handleIncomingAccept on the requester side reads it from this offer
  // copy to anchor the relationship, and the accepter passes it back in
  // its consent/accept-cmc delivery (`requesterOriginStreamId`). Without
  // it, the requester falls back to the request the accept names, else to
  // bare :_cmc:apps:<app-code>, and chat/system handlers that target a
  // per-request scope can't find the back-channel access.
  // Server-derived only: whatever the trigger carried is removed first (this
  // copy is trusted as the invite's scope by the requester's own handlers, so
  // a client must not choose it). A request written on no `:_cmc:apps:*`
  // stream takes `params.originStreamId` (the scope the mint hook resolved
  // for the owner's request), else leaves the copy without one.
  delete offerContent.originStreamId;
  const triggerStreamIds: string[] = Array.isArray(triggerEvent.streamIds) ? triggerEvent.streamIds : [];
  for (const sid of triggerStreamIds) {
    if (typeof sid === 'string' && sid.startsWith(C.NS_APPS + ':')) {
      offerContent.originStreamId = sid;
      break;
    }
  }
  if (offerContent.originStreamId == null && typeof params.originStreamId === 'string' &&
      params.originStreamId.startsWith(C.NS_APPS + ':')) {
    offerContent.originStreamId = params.originStreamId;
  }
  // The requester's identity is this core's, never the client's: whatever
  // the trigger carried is removed, then this account's canonical identity
  // is stamped. The accepter verifies it against the capability URL
  // (counterpartyClaim, counterpartyIdentity.ts).
  delete offerContent.requesterUsername;
  delete offerContent.requesterHost;
  delete offerContent.requesterUserId;
  offerContent.requesterUsername = requesterIdentity.username;
  offerContent.requesterHost = requesterIdentity.host;
  // A membership offer also names the requester's account id (the account
  // this request is written in, never a client value): the group's core
  // records it on the membership. No other offer carries it.
  if ((offerContent.request as { membership?: unknown } | null | undefined)?.membership === true) {
    offerContent.requesterUserId = userId;
  }

  await deps.mall.events.create(userId, {
    streamIds: [offerStreamId],
    type: C.ET_REQUEST,
    time: now(),
    content: offerContent,
  });

  // 3. The capability access: shared; expires per ttlSeconds, or never
  // when ttlSeconds is null (open-link only).
  const access = await deps.mall.accesses.create(userId, {
    type: 'shared',
    name: '__cmc-cap-' + capabilityId.substring(0, 8),
    permissions: [
      { streamId: offerStreamId, level: 'read' },
      { streamId: responsesStreamId, level: 'create-only' },
    ],
    clientData: {
      cmc: {
        kind: 'capability',
        capabilityId,
        requestEventId: triggerEvent.id ?? null,
        // Capability lifecycle: a state machine on the access itself.
        // `state` is 'open' at mint, flips to 'consumed' on the first
        // successful accept (single-use mode only), or to 'invalidated'
        // when the requester withdraws the link (either mode).
        capability: {
          mode,
          state: 'open',
          stateChangedAt: now(),
        },
        // Legacy advisory flag, kept for back-compat with anything
        // that may have grepped for it.
        singleUse: mode === 'single-use',
      },
    },
    ...(expiresAt != null ? { expires: expiresAt } : {}),
  });

  const capabilityUrl =
    access.apiEndpoint ??
    (deps.serviceUrlBase != null
      ? buildApiEndpoint(deps.serviceUrlBase, access.token!)
      : null);
  if (capabilityUrl == null) {
    throw new Error(
      'cmc/capability: minted access has no apiEndpoint and no serviceUrlBase fallback was provided'
    );
  }

  return {
    capabilityId,
    offerStreamId,
    responsesStreamId,
    capabilityUrl,
    expiresAt,
    accessId: access.id,
  };
}

/**
 * Plugin GC for a consumed or expired capability: deletes the access
 * AND the two per-capability streams. Idempotent: tolerates "not found"
 * on either delete so re-running on an already-cleaned capability is safe.
 *
 * Not wired to any automatic path; for operator-driven cleanup by explicit
 * capabilityId. Consumed and invalidated capabilities are kept on purpose so
 * a re-click gets a typed error. A future sweeper must skip capabilities
 * without expiry (open-link links that end only by invalidation).
 */
async function gcCapability (params: {
  userId: string;
  capabilityId: string;
  accessId: string;
  deps: { mall: MallLike };
}): Promise<void> {
  const { userId, capabilityId, accessId, deps } = params;
  const offerStreamId = C.offerStreamIdFor(capabilityId);
  const responsesStreamId = C.responsesStreamIdFor(capabilityId);

  // Delete access first so no further responses can be written.
  if (deps.mall.accesses.delete != null) {
    await ignoreNotFound(deps.mall.accesses.delete(userId, { id: accessId }));
  }
  await ignoreNotFound(deleteStream(deps.mall, userId, offerStreamId));
  await ignoreNotFound(deleteStream(deps.mall, userId, responsesStreamId));
}

/**
 * Update a capability access's `clientData.cmc.requestEventId` after
 * the trigger event has been persisted (and its id assigned by the
 * mall). The mint hook runs as middleware BEFORE `createEvent`, so
 * `triggerEvent.id` is null at mint time and the capability access
 * was minted with `requestEventId: null`. This post-create helper
 * stamps the now-known id so downstream consumers
 * (`handleIncomingAccept` reading `clientData.cmc.requestEventId` to
 * stamp `inviteEventId` on the inbox-mirror) can
 * resolve the original invite trigger event.
 *
 * Idempotent: if the access already has `requestEventId === id`,
 * returns `{ok:true}` without writing.
 */
async function setRequestEventIdOnAccess (params: {
  userId: string;
  accessId: string;
  requestEventId: string;
  deps: { mall: MallLike };
}): Promise<{ ok: boolean; reason?: string }> {
  const { userId, accessId, requestEventId, deps } = params;
  if (deps.mall.accesses?.get == null || deps.mall.accesses?.update == null) {
    return { ok: false, reason: 'mall-accesses-get-or-update-unavailable' };
  }
  // The mint hook minted by id; we have it directly, but the access
  // shape we need to preserve is unknown without a read. accesses.update
  // top-level merge replaces `clientData` whole-sale, so we read first.
  let acc: AccessRow | null;
  if (deps.mall.accesses.getOne != null) {
    acc = await deps.mall.accesses.getOne(userId, { id: accessId });
  } else {
    const list = await deps.mall.accesses.get(userId, {});
    acc = (list || []).find((a: AccessRow) => a?.id === accessId) ?? null;
  }
  if (acc == null) return { ok: false, reason: 'capability-access-not-found' };
  const cmcCd = acc.clientData?.cmc;
  if (cmcCd?.requestEventId === requestEventId) {
    return { ok: true }; // idempotent
  }
  await deps.mall.accesses.update(userId, {
    id: accessId,
    update: {
      clientData: {
        ...(acc.clientData || {}),
        cmc: {
          ...(cmcCd || {}),
          requestEventId,
        },
      },
    },
  });
  return { ok: true };
}

/**
 * Find the capability access for a given capabilityId. Used to read the
 * link's state when an accept or a refusal is handled (handleIncomingAccept,
 * handleIncomingRefuse), when it is withdrawn (handleInvalidateLink) and by
 * the state changes below. (The responses-stream write-hook reads the state
 * on the writing access itself.)
 *
 * Returns null if no matching access exists (the rare case where the
 * stream-id was forged or the access was deleted out-of-band).
 *
 * `accessId` is a hint (typically the `createdBy` of an event written with
 * the capability token): when the mall can read by id, the access is read
 * directly and checked. If it is a capability access for ANOTHER capability,
 * the event was written through that link while naming this one: null, so a
 * token for one invite cannot answer another. A hint that is not a capability
 * access (e.g. an inbox arrival written by a counterparty) falls back to the
 * scan.
 */
async function findCapabilityAccess (params: {
  userId: string;
  capabilityId: string;
  accessId?: string | null;
  deps: { mall: MallLike };
}): Promise<AccessRow | null> {
  const { userId, capabilityId, accessId, deps } = params;
  if (typeof accessId === 'string' && accessId.length > 0 && deps.mall.accesses?.getOne != null) {
    const acc = await deps.mall.accesses.getOne(userId, { id: accessId });
    const cmcCd = acc?.clientData?.cmc;
    if (acc != null && cmcCd?.kind === 'capability') {
      return cmcCd.capabilityId === capabilityId ? acc : null;
    }
  }
  if (deps.mall.accesses?.get == null) return null;
  const list = await deps.mall.accesses.get(userId, {});
  for (const acc of (list || [])) {
    const cmcCd = acc?.clientData?.cmc;
    if (cmcCd?.kind === 'capability' && cmcCd?.capabilityId === capabilityId) {
      return acc;
    }
  }
  return null;
}

/**
 * The reference a consumed single-use link keeps of the relationship that
 * consumed it (`clientData.cmc.capability.consumedBy`): a one-way digest of
 * the relationship access id, never the id itself. The capability access's
 * `clientData` is returned by `access-info` to whoever holds the link, so it
 * must name nothing a link holder could use.
 */
function consumedByRef (relationshipAccessId: string): string {
  return crypto.createHash('sha256').update('cmc-consumed-by:' + relationshipAccessId).digest('hex').slice(0, 32);
}

/**
 * Transition a capability access from `state: 'open'` to
 * `state: 'consumed'`. Called by handleIncomingAccept on the requester's
 * core once the accept's relationship access is minted (single-use mode).
 * Idempotent: calling on an already-consumed access writes nothing, and
 * `consumedBy` is written by the first consume only, never overwritten.
 * Open-link mode callers should NOT call this: who joined an open link is
 * the set of relationship accesses carrying its capabilityId (see
 * findLiveRelationshipForCapability).
 *
 * `consumedBy` is the relationship access the accept made (its id): stored as
 * `consumedByRef(id)`. An accept re-run on the consumed link passes only for
 * that relationship (handleIncomingAccept).
 *
 * On a link found already consumed, the result says so (`alreadyConsumed`)
 * with the reference stored by the consume that made it (`consumedBy`, null
 * when that consume recorded none): the caller tells whether the link is its
 * own relationship's or another accept's.
 */
async function markCapabilityConsumed (params: {
  userId: string;
  capabilityId: string;
  accessId?: string | null;
  consumedBy?: string | null;
  deps: { mall: MallLike; now?: () => number; logger?: { warn?: (msg: string, ctx?: unknown) => void } };
}): Promise<{ ok: boolean; reason?: string; skipped?: string; alreadyConsumed?: boolean; consumedBy?: string | null }> {
  const { userId, capabilityId, accessId, deps } = params;
  const acc = await findCapabilityAccess({ userId, capabilityId, accessId, deps });
  if (acc == null) return { ok: false, reason: 'capability-access-not-found' };
  const cmcCd = acc.clientData?.cmc;
  if (cmcCd?.capability?.state === 'consumed') {
    // Idempotent: nothing written.
    const stored = (cmcCd.capability as { consumedBy?: unknown }).consumedBy;
    return { ok: true, alreadyConsumed: true, consumedBy: typeof stored === 'string' && stored.length > 0 ? stored : null };
  }
  // A withdrawal won the race (handleInvalidateLink flipped the link to
  // `invalidated` between the accept's write-hook check and this consume): do
  // NOT overwrite it with `consumed`. The requester deliberately closed the
  // link; leaving it `invalidated` keeps the two sides' records coherent.
  if (cmcCd?.capability?.state === 'invalidated') {
    deps.logger?.warn?.('cmc/capability: not consuming a capability already invalidated by the requester', { capabilityId });
    return { ok: true, skipped: 'invalidated' };
  }
  if (deps.mall.accesses.update == null) {
    return { ok: false, reason: 'mall-accesses-update-unavailable' };
  }
  const now = deps.now ?? defaultNow;
  await deps.mall.accesses.update(userId, {
    id: acc.id,
    update: {
      clientData: {
        ...(acc.clientData || {}),
        cmc: {
          ...cmcCd,
          capability: {
            ...(cmcCd?.capability || {}),
            state: 'consumed',
            stateChangedAt: now(),
            ...(typeof params.consumedBy === 'string' && params.consumedBy.length > 0
              ? { consumedBy: consumedByRef(params.consumedBy) }
              : {}),
          },
        },
      },
    },
  });
  return { ok: true };
}

/**
 * The live relationship access a counterparty holds through an open-link
 * capability, or null. Who has joined an open-link invite is exactly the set
 * of relationship accesses carrying its `capabilityId`: deleting one (any
 * revoke path) is the un-join, so there is no separate list to keep in step.
 *
 * Identity key: lowercased username + slugified host, so a re-click spelled
 * with a different case or host form still matches.
 */
async function findLiveRelationshipForCapability (params: {
  userId: string;
  capabilityId: string;
  counterparty: { username?: unknown; host?: unknown } | null | undefined;
  deps: { mall: Pick<MallLike, 'accesses'> };
}): Promise<AccessRow | null> {
  const { userId, capabilityId, counterparty, deps } = params;
  if (counterparty == null ||
      typeof counterparty.username !== 'string' || counterparty.username.length === 0 ||
      typeof counterparty.host !== 'string' || counterparty.host.length === 0) {
    return null;
  }
  if (deps.mall.accesses?.get == null) return null;
  const key = counterpartyKey(counterparty.username, counterparty.host);
  const list = await deps.mall.accesses.get(userId, {});
  for (const acc of (list || [])) {
    const cmcCd = acc?.clientData?.cmc;
    if (cmcCd?.role !== 'counterparty' || cmcCd?.capabilityId !== capabilityId) continue;
    const cp = cmcCd.counterparty;
    if (typeof cp?.username !== 'string' || typeof cp?.host !== 'string') continue;
    if (counterpartyKey(cp.username, cp.host) === key) return acc;
  }
  return null;
}

function counterpartyKey (username: string, host: string): string {
  return username.toLowerCase() + '|' + slug.slugifyHost(host);
}

/**
 * Transition a capability access from `state: 'open'` to
 * `state: 'invalidated'`. Called by handleInvalidateLink when the
 * requester closes their own capability: an open-link to new joiners, or
 * a single-use invite nobody accepted yet. Idempotent:
 * already-`'invalidated'` is a no-op success. Already-`'consumed'`
 * capabilities are also a no-op success (a single-use link was accepted;
 * nothing to invalidate, the relationship is revoked instead).
 */
async function markCapabilityInvalidated (params: {
  userId: string;
  capabilityId: string;
  accessId?: string | null;
  deps: { mall: MallLike; now?: () => number };
}): Promise<{ ok: boolean; reason?: string; priorState?: string }> {
  const { userId, capabilityId, accessId, deps } = params;
  const acc = await findCapabilityAccess({ userId, capabilityId, accessId, deps });
  if (acc == null) return { ok: false, reason: 'capability-access-not-found' };
  const cmcCd = acc.clientData?.cmc;
  const state = cmcCd?.capability?.state;
  if (state === 'invalidated' || state === 'consumed') {
    // No-op, but report the state read now: a consume that landed between the
    // caller's own read and this one (handleInvalidateLink) must be surfaced as
    // `alreadyConsumed`, not as a plain success.
    return { ok: true, priorState: state };
  }
  if (deps.mall.accesses.update == null) {
    return { ok: false, reason: 'mall-accesses-update-unavailable' };
  }
  const now = deps.now ?? defaultNow;
  await deps.mall.accesses.update(userId, {
    id: acc.id,
    update: {
      clientData: {
        ...(acc.clientData || {}),
        cmc: {
          ...cmcCd,
          capability: {
            ...(cmcCd?.capability || {}),
            state: 'invalidated',
            stateChangedAt: now(),
          },
        },
      },
    },
  });
  return { ok: true, priorState: state as string | undefined };
}

async function deleteStream (mall: MallLike, userId: string, streamId: string): Promise<unknown> {
  if (typeof mall.streams.delete === 'function') return mall.streams.delete(userId, streamId);
  // The MallUserStreams class exposes deleteStream / removeStream / etc. in
  // different repo versions; tolerate missing method (tests inject minimal
  // streams.create only).
  return undefined;
}

async function ignoreNotFound<T> (p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err: unknown) {
    const e = err as { id?: string; data?: { id?: string }; message?: string };
    const id = e?.id || e?.data?.id;
    if (id === 'unknown-resource' || id === 'unknown-referenced-resource') return undefined;
    const msg = String(e?.message || err);
    if (msg.includes('not found') || msg.includes('unknown')) return undefined;
    throw err;
  }
}

function buildApiEndpoint (base: string, token: string): string {
  if (token == null || token === '') {
    throw new Error('cmc/capability: missing access token for apiEndpoint synthesis');
  }
  const trimmed = base.replace(/\/$/, '');
  // Insert token as URL username: https://<token>@<host>[:<port>]/...
  const idx = trimmed.indexOf('://');
  if (idx === -1) throw new Error('cmc/capability: serviceUrlBase must be an absolute URL');
  return trimmed.substring(0, idx + 3) + token + '@' + trimmed.substring(idx + 3) + '/';
}

export {
  DEFAULT_TTL_SECONDS,
  MIN_TTL_SECONDS,
  MAX_TTL_SECONDS,
  maxTtlSecondsFor,
  defaultIdGen,
  mintCapability,
  gcCapability,
  findCapabilityAccess,
  consumedByRef,
  markCapabilityConsumed,
  findLiveRelationshipForCapability,
  markCapabilityInvalidated,
  setRequestEventIdOnAccess,
  buildApiEndpoint,
};
export type { CapabilityMode, CapabilityState };
