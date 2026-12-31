/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: accept / refuse orchestration primitives.
 *
 * When an app writes `consent/accept-cmc` to its scope stream on the recipient's
 * platform, the plugin needs to:
 *
 *   1. Open the capability connection (URL is in the trigger's content).
 *   2. Read the offer event (`events.get` filtered on `consent/request-cmc`;
 *      the capability token reads only its own offer stream).
 *   3. Create the local data-grant access on the recipient's account with
 *      permissions from the offer + clientData.cmc.role='counterparty'
 *      (`member` for a membership).
 *   4. Deliver `consent/accept-cmc` to the requester's responses stream via
 *      the capability connection, carrying the data-grant's apiEndpoint.
 *   5. Receive the back-channel apiEndpoint from the requester: a
 *      `consent/back-channel-cmc` event it posts to this account's
 *      `:_cmc:inbox` through the data grant (handleIncomingBackChannel stores
 *      it on the data-grant access).
 *
 * This module exposes the offer read, the payload build and the deliveries
 * as separate, unit-testable functions; handleAccept.ts wires them together
 * and the dispatch loop applies retry + status updates.
 *
 * Refuse is the same shape minus the data-grant creation: just deliver
 * the refusal via the capability connection.
 *
 * outbound HTTP via outbound.ts.
 */

const C = require('./constants.ts');
const outbound = require('./outbound.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const { peerJsonProblem }: typeof import('./peerJson.ts') = require('./peerJson.ts');
// Permission-lexicon single point (pure module, covering the FULL
// accesses.create grammar: stream AND feature permissions).
const permissionSet = require('business/src/accesses/permissionSet.ts');

type PermissionLike = { streamId: string; level: string } | { feature: string; setting: string };
type OfferContent = {
  request?: { permissions?: unknown[]; accessType?: 'shared' | 'app' };
  requesterMeta?: { appId?: string; displayName?: string };
  // The requester's trigger stream, stamped by the requester's core when it
  // mints the capability (`:_cmc:apps:<app-code>[:<path>]`).
  originStreamId?: string;
};

type OfferEvent = {
  id: string;
  type: string;
  content: OfferContent;
};

type FetchResponse = {
  status: number;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
  headers?: { get?: (name: string) => string | null };
  body?: {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
      cancel: (reason?: unknown) => Promise<void> | void;
    };
  } | null;
};
type FetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal | null;
  /** A capability URL must resolve directly: never follow redirects
   * (a 3xx to an attacker-chosen host would turn the trusted outbound
   * fetch into an SSRF/open-redirect primitive). */
  redirect?: 'error' | 'follow' | 'manual';
};

/**
 * Hard ceiling on a capability read's response body. A legitimate offer
 * is a single small event (a few KB at most); anything larger is a
 * resource-exhaustion or misdirected-fetch signal and is rejected
 * instead of buffered into memory.
 */
const MAX_OFFER_BODY_BYTES = 256 * 1024;
type CapabilityDeps = {
  fetch: (url: string, init?: FetchInit) => Promise<FetchResponse>;
  timeoutMs?: number;
  logger?: { debug: (msg: string, ...rest: unknown[]) => void; warn: (msg: string, ...rest: unknown[]) => void };
};
type ApiError = Error & { status?: number; body?: unknown; id?: string };

/**
 * Read the offer event through a capability connection.
 *
 * The capability URL has format `https://<token>@<host>/`. We GET
 * `events?types[]=consent/request-cmc` without a streams filter: the access
 * has `read` on one specific offer stream (`:_cmc:_internal:offer:<capId>`)
 * only, so the answer holds the single accessible offer event.
 *
 * Returns the single offer event, or throws if the read fails, times out,
 * answers a body over MAX_OFFER_BODY_BYTES, or returns 0 / >1 events.
 */
async function readOfferViaCapability (params: {
  capabilityUrl: string;
  deps: CapabilityDeps;
}): Promise<OfferEvent> {
  const { capabilityUrl, deps } = params;
  const { token, base } = outbound.parseApiEndpoint(capabilityUrl);
  // Capability access has `read` on a single per-capability stream
  // (:_cmc:_internal:offer:<capId>) but the accepter doesn't know
  // <capId> from the capabilityUrl alone. Query events.get without a
  // streams filter: the access's permissions limit the response to
  // the one event that lives on the only stream this token can read.
  // types filter narrows to consent/request-cmc in case the offer stream
  // ever holds more than one event in future revisions.
  const url = base + 'events?types[]=' + encodeURIComponent(C.ET_REQUEST);

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutMs = deps.timeoutMs ?? outbound.DEFAULT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  if (controller != null) timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await deps.fetch(url, {
      method: 'GET',
      headers: { authorization: token, accept: 'application/json' },
      signal: controller?.signal,
      redirect: 'error',
    });
    if (timer != null) clearTimeout(timer);
    if (res.status < 200 || res.status >= 300) {
      const body = await safeJson(res);
      const err: ApiError = new Error('cmc/accept: capability events.get failed: ' + res.status);
      err.status = res.status;
      err.body = body;
      // 401/403 cover "never existed" + "expired past TTL" (current
      // cores answer 403: `invalid-access-token` / `forbidden`; auth
      // can't tell them apart, and the plugin doesn't keep tombstones).
      // The single-use `consumed` state is NOT hit here: that case has
      // the access still present but its CMC state flipped, and is
      // caught by the responses-stream write-hook (emits
      // CAPABILITY_CONSUMED via a 4xx with that id).
      if (res.status === 401 || res.status === 403) {
        err.id = CmcErrorIds.CAPABILITY_INVALID;
      }
      throw err;
    }
    const body = await readOfferBody(res) as { events?: OfferEvent[] } | null;
    const events = body?.events ?? [];
    if (events.length === 0) {
      const err: ApiError = new Error('cmc/accept: capability returned no offer events');
      err.id = CmcErrorIds.CAPABILITY_EMPTY;
      throw err;
    }
    if (events.length > 1) {
      const err: ApiError = new Error(
        'cmc/accept: capability returned ' + events.length + ' offer events; expected 1'
      );
      err.id = CmcErrorIds.CAPABILITY_MULTIPLE_OFFERS;
      throw err;
    }
    return events[0];
  } catch (err: unknown) {
    if (timer != null) clearTimeout(timer);
    if ((err as Error)?.name === 'AbortError') {
      const t: ApiError = new Error('cmc/accept: capability events.get timed out');
      t.id = CmcErrorIds.CAPABILITY_TIMEOUT;
      throw t;
    }
    // A guarded fetch refusing the capability URL (private or reserved
    // address, http, redirect, oversized answer).
    if ((err as { code?: string })?.code === 'EPEERREFUSED') {
      const r: ApiError = new Error('cmc/accept: capability URL may not be called: ' + (err as Error).message);
      r.id = CmcErrorIds.CAPABILITY_DESTINATION_REFUSED;
      throw r;
    }
    throw err;
  }
}

/**
 * Permissions offered by the request, derived from the offer event's
 * content.request.permissions. Validated against the full
 * accesses.create permission lexicon (stream AND feature permissions,
 * e.g. selfRevoke). Returned in CONSENT form: the `mandatory`
 * annotation is preserved for grant validation and consent display;
 * strip it (permissionSet.stripConsentAnnotations) before minting.
 */
function permissionsFromOffer (offerEvent: OfferEvent): PermissionLike[] {
  const perms = offerEvent?.content?.request?.permissions;
  if (!Array.isArray(perms) || perms.length === 0) {
    const err: ApiError = new Error('cmc/accept: offer has no permissions');
    err.id = CmcErrorIds.OFFER_EMPTY_PERMISSIONS;
    throw err;
  }
  try {
    return permissionSet.normalizePermissions(perms, { consent: true });
  } catch (e: unknown) {
    const err: ApiError = new Error('cmc/accept: offer permissions invalid: ' + (e as Error).message);
    err.id = CmcErrorIds.OFFER_INVALID_PERMISSIONS;
    throw err;
  }
}

/** The offer's user-choice flag, default FALSE (all-or-nothing). */
function allowsUserChoice (offerEvent: OfferEvent): boolean {
  return (offerEvent?.content?.request as { allowUserChoice?: unknown } | undefined)?.allowUserChoice === true;
}

/**
 * The Pryv access `type` the requester asked the data-grant to be minted as.
 * Default `shared` (a plain, non-delegable grant). `app` opts the grant into
 * account-management capability so the approved requester can `accesses.create`
 * subset-scoped, individually-named sub-accesses from it (least-privilege
 * re-delegation with per-actor audit attribution, open-pryv.io#107). Any other
 * value is rejected. A `shared` grant cannot call `accesses.*`; an `app` grant
 * can create/manage `shared` sub-accesses within its own permissions.
 */
function accessTypeFromOffer (offerEvent: OfferEvent): 'shared' | 'app' {
  const t = (offerEvent?.content?.request as { accessType?: unknown } | undefined)?.accessType;
  if (t == null) return 'shared';
  if (t !== 'shared' && t !== 'app') {
    const err: ApiError = new Error(
      'cmc/accept: request.accessType must be "shared" (default) or "app"; got ' + JSON.stringify(t));
    err.id = CmcErrorIds.OFFER_INVALID_ACCESS_TYPE;
    throw err;
  }
  return t;
}

/**
 * Build the access-create payload for the recipient's local data-grant.
 * The access has the offer's permissions (or the granted subset) PLUS
 * `extraPermissions`: in handleAccept, create-only on `:_cmc:inbox` and
 * contribute on the anchor chat + collector streams (so the requester
 * can POST chat / system messages to us via this same apiEndpoint: the
 * data-grant is also the messaging channel from the requester's side).
 * Carries the counterparty identity in clientData.cmc, with
 * role='counterparty' (`member` for a membership).
 *
 * `extraPermissions` are appended to the base permissions; the caller is
 * responsible for ensuring the streams exist (handleAccept provisions the
 * anchors before calling accesses.create, and leaves their permissions out
 * when it has no scope or the provisioning failed).
 */
function buildDataGrantPayload (params: {
  offerEvent: OfferEvent;
  counterparty: { username: string; host: string };
  accessName?: string;
  features?: { chat?: boolean; systemMessaging?: boolean; reach?: boolean };
  extraPermissions?: PermissionLike[];
  // Consent downgrade: grant only this subset of the offer's
  // permissions (full lexicon, exact-entry identity). Must be a
  // non-empty ⊆ of the offer's set, else throws
  // `cmc-granted-permissions-not-subset`; a narrower set than the offer
  // without `allowUserChoice` (outside a membership), or one leaving out a
  // mandatory entry, throws the matching user-choice / mandatory error id.
  grantedPermissions?: PermissionLike[];
  // The id of the local `consent/accept-cmc` event that triggered this
  // data-grant. Stamped on `clientData.cmc.acceptEventId` so client
  // code can find the resulting access by the event id it just wrote,
  // instead of disambiguating by accessName (which collides across
  // re-runs from the same app/counterparty pair).
  acceptEventId?: string;
  // The relationship's per-request scope stream (the offer's originStreamId,
  // e.g. `:_cmc:apps:my-app:study-a`). Stamped so later deliveries can tell
  // this relationship apart from another with the same peer under the same
  // app. Omitted by callers that have no scope to hand; the selector then
  // derives it from the grant's own channel permissions.
  scopeStreamId?: string | null;
  // A membership offer (`request.membership: true`): the access minted is the
  // membership access (`role: 'member'`), the administrator may narrow the
  // teams whatever the offer's `allowUserChoice` says, and the record of the
  // approval rides on the access. `approvedBy` is the delegation marker when
  // a delegate accepted, null for the owner. `memberUserId` is the member's
  // account id as the member's core stamped it on the offer (absent: null).
  membership?: { approvedBy: Record<string, unknown> | null; memberUserId?: string | null };
}): Record<string, unknown> {
  const { offerEvent, counterparty, accessName, features, extraPermissions, grantedPermissions, acceptEventId, scopeStreamId, membership } = params;
  const meta = offerEvent?.content?.requesterMeta ?? {};
  const memberName = membership != null ? memberDisplayName(meta.displayName) : null;
  const appCode = requesterAppCodeFromOffer(offerEvent);
  const computedName = accessName ??
    ((membership != null ? C.MEMBERSHIP_GRANT_ACCESS_NAME_PREFIX : C.DATA_GRANT_ACCESS_NAME_PREFIX) + (appCode || 'app') + ':' + counterparty.username + '@' + counterparty.host);
  const offeredPerms = permissionsFromOffer(offerEvent); // consent form (mandatory preserved)
  let basePerms: PermissionLike[];
  if (grantedPermissions != null) {
    let normalized: PermissionLike[];
    try {
      normalized = permissionSet.normalizePermissions(grantedPermissions);
    } catch (e: unknown) {
      const err: ApiError = new Error('cmc/accept: grantedPermissions invalid: ' + (e as Error).message);
      err.id = CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET;
      throw err;
    }
    if (normalized.length === 0) {
      const err: ApiError = new Error('cmc/accept: grantedPermissions must not be empty (refuse instead)');
      err.id = CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET;
      throw err;
    }
    // THE consent-grant rule (single point): granted ⊆ offered; without
    // request.allowUserChoice the grant is ALL OR NOTHING; with it,
    // mandatory entries must still be granted.
    const check = permissionSet.checkConsentGrant(normalized, offeredPerms, membership != null || allowsUserChoice(offerEvent));
    if (!check.ok) {
      const err: ApiError = new Error(
        'cmc/accept: grantedPermissions rejected (' + check.reason + '); offending: ' +
        JSON.stringify(check.offending)
      );
      err.id = check.reason === 'choice-not-allowed'
        ? CmcErrorIds.USER_CHOICE_NOT_ALLOWED
        : (check.reason === 'mandatory-refused'
            ? CmcErrorIds.MANDATORY_PERMISSION_REFUSED
            : CmcErrorIds.GRANTED_PERMISSIONS_NOT_SUBSET);
      throw err;
    }
    basePerms = normalized;
  } else {
    // No explicit grant → the whole offer, sans consent annotations.
    basePerms = permissionSet.stripConsentAnnotations(offeredPerms);
  }
  const allPerms = Array.isArray(extraPermissions) && extraPermissions.length > 0
    ? basePerms.concat(extraPermissions)
    : basePerms;
  const membershipStamp = membership == null
    ? {}
    : {
        membership: {
          approvedBy: membership.approvedBy,
          // What the member asked for, team by team; the granted set is the
          // access's own permissions.
          requestedScopes: offeredPerms
            .map((p) => (p as { streamId?: unknown }).streamId)
            .filter((s): s is string => typeof s === 'string'),
          // The member's account id, when its core reported it: the review
          // of the group's applications tells its members apart by it.
          ...(typeof membership.memberUserId === 'string' ? { memberUserId: membership.memberUserId } : {}),
        },
      };
  return {
    type: membership != null ? 'shared' : accessTypeFromOffer(offerEvent),
    name: computedName,
    permissions: allPerms,
    clientData: {
      cmc: {
        role: membership != null ? C.ROLE_MEMBER : C.ROLE_COUNTERPARTY,
        ...membershipStamp,
        // The requester's app-code, derived the way the requester derives
        // its own: from the offer's stamped origin stream, so both sides of
        // the relationship carry the same value (matching, revoke
        // correlation, channel stream-ids). `requesterMeta.appId` is only a
        // fallback for offers minted before the origin was stamped.
        appCode,
        // The relationship's per-request scope. Unlike appCode (which is the
        // app scope, shared by every relationship of that app) this names
        // THIS relationship on both accounts, so deliveries can be routed to
        // the right grant when one peer holds several. See relationshipKey.ts.
        scopeStreamId: typeof scopeStreamId === 'string' ? scopeStreamId : null,
        // A member's name as they gave it when asking to join: the group
        // account reads its members from these accesses.
        counterparty: membership != null && memberName != null
          ? { ...counterparty, displayName: memberName }
          : counterparty,
        offerEventId: offerEvent.id,
        acceptEventId: acceptEventId ?? null,
        // The back-channel apiEndpoint is stamped by handleIncomingBackChannel
        // when the requester's plugin delivers it.
        backChannelApiEndpoint: null,
        features: features ?? null,
      },
    },
  };
}

/**
 * The requester's app-code for an offer. The requester's core stamps the
 * offer with the stream its request was written on (`originStreamId`, under
 * `:_cmc:apps:<app-code>`) and derives its own side's app-code from that
 * stream; the accepter must use the same source or the two sides disagree
 * whenever the app's self-declared `requesterMeta.appId` differs from the
 * stream segment. `requesterMeta.appId` is only the fallback for an offer
 * without an origin stream (older requester cores). Null when neither gives
 * a non-empty string.
 */
function requesterAppCodeFromOffer (offerEvent: OfferEvent | undefined | null): string | null {
  const origin = offerEvent?.content?.originStreamId;
  if (typeof origin === 'string') {
    const fromOrigin = C.getAppCode(origin);
    if (typeof fromOrigin === 'string' && fromOrigin.length > 0) return fromOrigin;
  }
  const appId = offerEvent?.content?.requesterMeta?.appId;
  return typeof appId === 'string' && appId.length > 0 ? appId : null;
}

const MEMBER_DISPLAY_NAME_MAX = 200;

/**
 * The name a member gave, as kept on the membership access: the requester
 * writes it freely, so control and direction-override characters are removed,
 * spaces trimmed and the length capped. Null when nothing is left.
 */
function memberDisplayName (value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '').trim();
  if (cleaned === '') return null;
  return Array.from(cleaned).slice(0, MEMBER_DISPLAY_NAME_MAX).join('');
}

/**
 * POST a `consent/accept-cmc` event into the requester's responses stream via
 * the capability connection. Carries the recipient's data-grant apiEndpoint
 * so the requester's plugin can mint the back-channel access pointing at it.
 */
async function deliverAcceptViaCapability (params: {
  capabilityUrl: string;
  capabilityId: string;
  dataGrantApiEndpoint: string;
  counterparty: { username: string; host: string };
  features?: { chat?: boolean; systemMessaging?: boolean; reach?: boolean };
  // Carry the requester's app-code (requesterAppCodeFromOffer: from the
  // offer's originStreamId, else requesterMeta.appId), the per-request
  // origin streamId (from offer.originStreamId), and
  // the offer-event id back so the requester's handleIncomingAccept
  // can mint the back-channel access exactly scoped to the original
  // app + per-request sub-path. The requester prefers the scope of its own
  // copy of the offer; these are its fallback when that copy carries none.
  requesterAppCode?: string;
  requesterOriginStreamId?: string;
  // The accepter's accept trigger id (delivered as `acceptEventId`).
  acceptEventId?: string;
  offerEventId?: string;
  // True when the offer was a membership request: the requester's plugin
  // marks the inbox mirror so a member app can tell the accept apart. The
  // requester's own copy of the offer stays the authority when it has one.
  membership?: boolean;
  deps: CapabilityDeps;
}): Promise<{ ok: boolean; response: unknown }> {
  // The capability access has create-only on the per-capability
  // responses stream (:_cmc:_internal:responses:<capId>), not the
  // parent. Build the leaf id from capabilityId (carried in the
  // offer event's content).
  const responsesStreamId = C.responsesStreamIdFor(params.capabilityId);
  const r = await outbound.postToPeer({
    apiEndpoint: params.capabilityUrl,
    path: 'events',
    body: {
      streamIds: [responsesStreamId],
      type: C.ET_ACCEPT,
      content: {
        from: params.counterparty,
        // Informative: the requester takes the capability from the
        // responses stream this accept is written to, and fails an accept
        // whose capabilityId names another one.
        capabilityId: params.capabilityId,
        grantedAccess: { apiEndpoint: params.dataGrantApiEndpoint },
        features: params.features ?? null,
        requesterAppCode: params.requesterAppCode ?? null,
        requesterOriginStreamId: params.requesterOriginStreamId ?? null,
        originalEventId: params.offerEventId ?? null,
        // The accepter's own accept trigger: the requester records it on its
        // back-channel, and a revoke names it, so a notice that arrives after
        // the relationship was re-established is told apart from a current
        // one (handleIncomingRevoke).
        acceptEventId: params.acceptEventId ?? null,
        ...(params.membership === true ? { membership: true } : {}),
      },
    },
    deps: params.deps,
  });
  return { ok: r.ok, response: r };
}

/**
 * POST a `consent/refuse-cmc` event into the requester's responses stream via
 * the capability connection. No data-grant created on the recipient side.
 */
async function deliverRefuseViaCapability (params: {
  capabilityUrl: string;
  capabilityId: string;
  counterparty: { username: string; host: string };
  reason?: unknown;
  deps: CapabilityDeps;
}): Promise<{ ok: boolean; response: unknown }> {
  const responsesStreamId = C.responsesStreamIdFor(params.capabilityId);
  const r = await outbound.postToPeer({
    apiEndpoint: params.capabilityUrl,
    path: 'events',
    body: {
      streamIds: [responsesStreamId],
      type: C.ET_REFUSE,
      content: {
        from: params.counterparty,
        // See deliverAcceptViaCapability above: same rationale for
        // stamping capabilityId so the requester-side handler can
        // find the invite the refusal answers.
        capabilityId: params.capabilityId,
        // `consent/refuse-cmc` requires `capabilityUrl`: without it the
        // requester's core refuses the delivery. Sent without its token, which
        // the requester does not need back and should not store in the event.
        capabilityUrl: outbound.stripCredentials(params.capabilityUrl),
        // `reason` must be an object when present; omit rather than send null.
        ...(params.reason != null ? { reason: params.reason } : {}),
      },
    },
    deps: params.deps,
  });
  return { ok: r.ok, response: r };
}

/**
 * Read a response body as text with a hard byte ceiling. A declared
 * `content-length` over the ceiling is refused first; then a streaming
 * reader (real fetch) is preferred, so an oversize body is aborted mid-read
 * and never fully buffered; fakes without a stream fall back to `text()`.
 *
 * Returns the body text, or `null` when the response exposes no readable
 * text interface (the caller then falls back to `res.json()`). Throws an
 * `ApiError` (`CAPABILITY_OFFER_TOO_LARGE`) when the body exceeds
 * `maxBytes`.
 */
async function readCappedText (res: FetchResponse, maxBytes: number): Promise<string | null> {
  const cl = res.headers?.get?.('content-length');
  if (cl != null && cl !== '') {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) throw offerTooLarge();
  }
  const reader = res.body?.getReader?.();
  if (reader != null) {
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value != null) {
        received += value.byteLength;
        if (received > maxBytes) {
          try { await reader.cancel('cmc/accept: offer body exceeds cap'); } catch (_e) { /* ignore */ }
          throw offerTooLarge();
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw offerTooLarge();
    return text;
  }
  return null;
}

function offerTooLarge (): ApiError {
  const err: ApiError = new Error(
    'cmc/accept: capability response body exceeds ' + MAX_OFFER_BODY_BYTES + ' bytes');
  err.id = CmcErrorIds.CAPABILITY_OFFER_TOO_LARGE;
  return err;
}

/**
 * Capped read of the success-path offer body. Propagates the oversize
 * rejection; a parse failure degrades to `null` (→ empty-offer path,
 * matching the prior `safeJson` behaviour). An offer that parses but holds
 * a lone UTF-16 surrogate or a NUL, or is nested too deep (peerJson.ts), is refused
 * whole (`cmc-handler-offer-read-failed`, the cause in the message): parts
 * of it are written through the mall, past the API's own input check.
 */
async function readOfferBody (res: FetchResponse): Promise<unknown> {
  const text = await readCappedText(res, MAX_OFFER_BODY_BYTES);
  let body: unknown;
  if (text == null) {
    try { body = await res.json(); } catch (_e) { return null; }
  } else {
    if (text.length === 0) return null;
    try { body = JSON.parse(text); } catch (_e) { return null; }
  }
  const problem = peerJsonProblem(body);
  if (problem != null) {
    const err: ApiError = new Error('cmc/accept: the capability\'s offer is not usable: ' + problem);
    err.id = CmcErrorIds.HANDLER_OFFER_READ_FAILED;
    throw err;
  }
  return body;
}

/** Capped read that swallows every failure (used on the error path,
 * where the body is diagnostic only and must never mask the status); a
 * body the peer JSON check refuses reads as no body. */
async function safeJson (res: FetchResponse): Promise<unknown> {
  try {
    const text = await readCappedText(res, MAX_OFFER_BODY_BYTES);
    const body = text == null ? await res.json() : (text.length ? JSON.parse(text) : null);
    return peerJsonProblem(body) == null ? body : null;
  } catch (_e) { return null; }
}

export {
  readOfferViaCapability,
  permissionsFromOffer,
  allowsUserChoice,
  accessTypeFromOffer,
  buildDataGrantPayload,
  requesterAppCodeFromOffer,
  deliverAcceptViaCapability,
  deliverRefuseViaCapability,
};
