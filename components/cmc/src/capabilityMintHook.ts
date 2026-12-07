/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, MallLike } from './_types.ts';

const require = createRequire(import.meta.url);

/**
 * CMC plugin: events.create middleware that mints a capability access
 * for `consent/request-cmc` triggers with `capabilityRequested: true`.
 *
 * Runs synchronously inside the events.create chain BEFORE `createEvent`:
 *   - if the trigger is consent/request-cmc + capabilityRequested === true,
 *     calls capability.mintCapability (which creates 2 streams + offer
 *     event + shared access via direct mall calls);
 *   - stamps context.newEvent.content with capabilityUrl +
 *     capabilityExpiresAt + capabilityAccessId + capabilityId, and
 *     `status: 'pending'`, before the trigger gets persisted, so the
 *     integrity hash + the events.create response include the capability
 *     handles.
 *
 * Errors during minting surface as middleware errors (the trigger is
 * NOT persisted). The events.create caller sees a normal API error.
 * Tests inject fakes via deps.
 */

const C = require('./constants.ts');
const capabilityMod = require('./capability.ts');
const { CmcErrorIds } = require('./errorIds.ts');

type ErrorFactory = {
  invalidOperation: (message: string, details?: Record<string, unknown>) => Error;
  forbidden?: (message: string) => Error;
  unexpectedError?: (err: unknown) => Error;
};

/**
 * Refusal when the writing access carries `accessCreation: forbidden`: a
 * capability is an access minted on the account and handed on (its link, then
 * the counterparty's back-channel access), so an access barred from creating
 * accesses may not request one.
 */
const ACCESS_CREATION_FORBIDDEN = 'Creating accesses is not allowed with this access: it carries the feature permission "accessCreation: forbidden", which also bars requesting a capability (capabilityRequested).';

/** Whether the writing access may mint accesses (no `accessCreation: forbidden`). */
function writerMayCreateAccesses (context: MwContext): boolean {
  const access = context.access as { isPersonal?: () => boolean; canCreateAccesses?: () => boolean } | null | undefined;
  if (access == null || typeof access.canCreateAccesses !== 'function') return true;
  if (typeof access.isPersonal === 'function' && access.isPersonal()) return true;
  return access.canCreateAccesses();
}

type Deps = {
  mall: MallLike;
  errors: ErrorFactory;
  idGen?: () => string;
  now?: () => number;
  serviceUrlBase?: string;
  logger?: CmcLogger;
  // The account's {username, host}, stamped on the offer event as
  // content.requesterUsername / requesterHost so the accepter's handleAccept
  // can verify it and compute the counterparty's CANONICAL host (e.g.
  // `pryv.me` in a federated subdomain-style deployment) instead of the
  // per-user URL hostname (`<username>.pryv.me`). Required: absent, or a
  // lookup that fails, refuses the request (`cmc-mint-identity-unavailable`).
  selfIdentityFor?: (userId: string) => Promise<{ username: string; host: string }> | { username: string; host: string };
};

type MwContext = {
  user?: { id?: string; [k: string]: unknown };
  newEvent?: { id?: string; type?: string; content?: Record<string, unknown>; [k: string]: unknown };
  cmc?: Record<string, unknown>;
  [k: string]: unknown;
};
type MwNext = (err?: unknown) => unknown;
type Middleware = (context: MwContext, params: unknown, result: unknown, next: MwNext) => unknown | Promise<unknown>;

/**
 * Post-create middleware: AFTER `createEvent` persists the
 * consent/request-cmc trigger and assigns its real event id, stamp
 * that id onto the capability access's `clientData.cmc.requestEventId`.
 *
 * Why this is a separate hook from the mint hook: the mint hook fires
 * BEFORE createEvent, so `context.newEvent.id` is null at mint time
 * (it's assigned by the mall during persist). An implementer reported null
 * requestEventId on real deploys; unit tests passed only because
 * fixtures set explicit `id`. Without this post-stamp, the
 * inviteEventId-on-inbox-mirror feature degrades silently because the
 * source `requestEventId` is null on real-deploy capability accesses.
 *
 * Best-effort: errors are logged but don't fail the trigger create.
 * The base `consent/request-cmc` event is already persisted at this
 * point; failing the request here would leave the user with an
 * orphan event the caller can't see (returned the error instead).
 */
function createCapabilityPostCreateHook (deps: Deps): Middleware {
  return async function cmcCapabilityPostCreateHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    if (event.type !== C.ET_REQUEST) return next();
    if (event.content?.capabilityRequested !== true) return next();
    if (typeof event.id !== 'string' || event.id.length === 0) return next();
    const accessId = event.content?.capabilityAccessId as string | undefined;
    if (typeof accessId !== 'string' || accessId.length === 0) return next();
    const userId = context.user?.id;
    if (typeof userId !== 'string') return next();
    try {
      await capabilityMod.setRequestEventIdOnAccess({
        userId,
        accessId,
        requestEventId: event.id,
        deps: { mall: deps.mall },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.logger?.warn?.('cmc/capability-post-create: requestEventId stamp failed (non-fatal)', {
        userId,
        accessId,
        eventId: event.id,
        error: message,
      });
    }
    next();
  };
}

/**
 * Returns a middleware that fires for consent/request-cmc events with
 * capabilityRequested:true on context.newEvent. Other events passthrough.
 */
function createCapabilityMintHook (deps: Deps): Middleware {
  return async function cmcCapabilityMintHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    if (event.type !== C.ET_REQUEST) return next();
    if (event.content?.capabilityRequested !== true) return next();
    if (!writerMayCreateAccesses(context)) {
      return next(deps.errors.forbidden != null
        ? deps.errors.forbidden(ACCESS_CREATION_FORBIDDEN)
        : deps.errors.invalidOperation(ACCESS_CREATION_FORBIDDEN));
    }

    const userId = context.user?.id;
    if (typeof userId !== 'string') {
      return next(deps.errors.invalidOperation(
        'CMC capability-mint hook: missing user.id on context',
        { id: 'cmc-mint-missing-user' }
      ));
    }

    // The identity stamped on the offer is this core's account, never a
    // value of the trigger. A lookup that fails or names no account refuses
    // the request: no offer without it (the trigger is not stored).
    let requesterIdentity: { username: string; host: string } | null = null;
    if (typeof deps.selfIdentityFor === 'function') {
      try {
        requesterIdentity = await Promise.resolve(deps.selfIdentityFor(userId));
      } catch (err: unknown) {
        deps.logger?.warn?.('cmc/capability-mint: the requester identity could not be read', {
          userId, error: String((err as Error)?.message || err),
        });
        requesterIdentity = null;
      }
    }
    if (requesterIdentity == null || typeof requesterIdentity.username !== 'string' || requesterIdentity.username.length === 0 ||
        typeof requesterIdentity.host !== 'string' || requesterIdentity.host.length === 0) {
      return next(deps.errors.invalidOperation(
        'CMC capability mint: this account\'s identity could not be read; write the request again',
        { id: CmcErrorIds.MINT_IDENTITY_UNAVAILABLE }
      ));
    }

    // Per-invite TTL from `content.request.expiresAt` (absolute
    // unix-seconds timestamp; lib-js `cmc.createInvite({expiresAt})`
    // writes it there). When present, convert to `ttlSeconds` for
    // mintCapability and apply the bounds of the invite's mode
    // (single-use [60s, 30d]; open-link >= 60s, no upper bound).
    // `null` means no expiry, open-link only. A refusal rejects the
    // createInvite at this layer: the trigger event is NOT persisted,
    // the events.create caller gets a typed API error.
    // Absent / other non-number → fall through to mintCapability's
    // DEFAULT_TTL_SECONDS (7d).
    const requestedMode = (event.content?.capability as { mode?: string } | undefined)?.mode;
    const mode = requestedMode === 'open-link' ? 'open-link' : 'single-use';
    let ttlSeconds: number | null | undefined;
    const callerExpiresAt = (event.content?.request as { expiresAt?: number | null } | undefined)?.expiresAt;
    if (callerExpiresAt === null) {
      if (mode !== 'open-link') {
        return next(deps.errors.invalidOperation(
          'CMC capability without expiry is only allowed for open-link invites (capability.mode: "open-link").',
          { id: CmcErrorIds.CAPABILITY_NO_EXPIRY_NOT_ALLOWED, mode }
        ));
      }
      ttlSeconds = null;
    } else if (typeof callerExpiresAt === 'number' && Number.isFinite(callerExpiresAt)) {
      // Same whole-second clock as mintCapability, which adds the TTL to
      // its own floored now(): a fractional now here made the stamped
      // expiry land one second before the requested one.
      const now = (deps.now ?? (() => Math.floor(Date.now() / 1000)))();
      const computed = Math.floor(callerExpiresAt - now);
      const min = capabilityMod.MIN_TTL_SECONDS;
      const max = capabilityMod.maxTtlSecondsFor(mode);
      if (computed < min || (max != null && computed > max)) {
        return next(deps.errors.invalidOperation(
          max == null
            ? 'CMC capability TTL out of range: expiresAt resolves to ' + computed +
              's, must be at least ' + min + 's from now (open-link has no upper bound).'
            : 'CMC capability TTL out of range: expiresAt resolves to ' + computed +
              's, must be within [' + min + ', ' + max + '] seconds from now.',
          {
            id: CmcErrorIds.CAPABILITY_TTL_OUT_OF_RANGE,
            mode,
            expiresAt: callerExpiresAt,
            computedTtlSeconds: computed,
            minTtlSeconds: min,
            maxTtlSeconds: max,
          }
        ));
      }
      ttlSeconds = computed;
    }

    try {
      const result = await capabilityMod.mintCapability({
        userId,
        triggerEvent: event,
        ttlSeconds,
        deps: {
          mall: deps.mall,
          idGen: deps.idGen,
          now: deps.now,
          serviceUrlBase: deps.serviceUrlBase,
        },
        requesterIdentity,
      });

      // Stamp the trigger's content BEFORE createEvent persists it, so
      // the persisted event + integrity hash + events.create response
      // all carry the capability handles.
      event.content = {
        ...(event.content || {}),
        capabilityUrl: result.capabilityUrl,
        capabilityExpiresAt: result.expiresAt,
        capabilityAccessId: result.accessId,
        capabilityId: result.capabilityId,
        status: 'pending',
      };
      context.newEvent = event;
      context.cmc = context.cmc || {};
      context.cmc.capabilityMinted = {
        capabilityId: result.capabilityId,
        accessId: result.accessId,
        offerStreamId: result.offerStreamId,
        responsesStreamId: result.responsesStreamId,
      };

      next();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.logger?.warn?.('cmc/capability-mint: failed', {
        userId,
        error: message,
      });
      const wrap = deps.errors.unexpectedError
        ? deps.errors.unexpectedError(err)
        : deps.errors.invalidOperation(
          'CMC capability mint failed: ' + message,
          { id: 'cmc-mint-failed', error: message }
        );
      next(wrap);
    }
  };
}

export { createCapabilityMintHook, createCapabilityPostCreateHook };
