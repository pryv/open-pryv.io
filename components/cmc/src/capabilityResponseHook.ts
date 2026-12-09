/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { CmcLogger, MallAccessesLike } from './_types.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: events.create middleware that gates writes to a
 * per-capability responses stream (`:_cmc:_internal:responses:<capId>`)
 * by the capability access's lifecycle state.
 *
 * When the accepter's plugin POSTs `consent/accept-cmc` (or a refuse) to
 * the requester via the capability URL, the event lands on the requester's
 * responses stream and `handleIncomingAccept` runs from the dispatch
 * middleware. This hook judges the write first, so the accepter gets a
 * typed `error.id` instead of a success it would have to disambiguate from
 * the trigger's status updates. In order:
 *   - a capability `consumed` (`cmc-capability-consumed`) or `invalidated`
 *     (`cmc-capability-invalidated`) is refused;
 *   - an accept whose claimed accepter host is not allowed by
 *     `cmc.allowedPeerHosts` is refused (403);
 *   - open-link (`clientData.cmc.capability.mode === 'open-link'`, never
 *     turned `consumed` by an accept): an accept by a subject who still
 *     holds a live relationship through it is refused
 *     (`cmc-capability-already-accepted-by-you`);
 *   - single-use: an accept takes the claim on the link (`claimAccept`); an
 *     accept of another accepter while the claim is held is refused as
 *     consumed.
 * An access without the capability marker passes through.
 */

const C = require('./constants.ts');
const capabilityMod = require('./capability.ts');
const peerHostGate: typeof import('./peerHostGate.ts') = require('./peerHostGate.ts');

type ErrorFactory = {
  invalidOperation: (message: string, details?: Record<string, unknown>) => Error;
  forbidden: (message?: string, details?: Record<string, unknown>) => Error;
};

type CapabilityCd = {
  state?: string;
  mode?: string;
  stateChangedAt?: number;
  [k: string]: unknown;
};
type NewEventLike = {
  streamIds?: string[];
  type?: string;
  content?: { from?: { username?: string; host?: string } };
};
type MwContext = {
  newEvent?: NewEventLike;
  user?: { id?: string };
  access?: { clientData?: { cmc?: { capabilityId?: string | null; capability?: CapabilityCd; [k: string]: unknown }; [k: string]: unknown }; [k: string]: unknown };
  [k: string]: unknown;
};
type MwNext = (err?: unknown) => void;
type Middleware = (context: MwContext, params: unknown, result: unknown, next: MwNext) => unknown | Promise<unknown>;

const { CmcErrorIds } = require('./errorIds.ts');

/**
 * `mall` is optional: without it the open-link re-click check is skipped (unit
 * constructions that only exercise the state gate).
 *
 * `claimAccept` takes the single-use link for the accept being written, in
 * the name of its accepter (`content.from`): create-if-absent on a key of the
 * account and the capability, shared by the API workers of the core, held a
 * short while. The link only turns `consumed` once `handleIncomingAccept` has
 * handled that accept, so without the claim two accepts arriving together both
 * read `open` and both open a relationship. While the claim is held, an accept
 * of another accepter is refused as consumed; the holder's own accept passes
 * again (a re-delivery, which heals its relationship in place). If the accept
 * fails before the consume, the link takes other accepters once the claim
 * expires. A store that cannot answer lets the accept through (the state
 * check above still applies). Without `claimAccept` the check is skipped.
 */
function createCapabilityResponseHook (deps: {
  errors: ErrorFactory;
  mall?: { accesses: MallAccessesLike };
  logger?: CmcLogger;
  // Which platforms this one exchanges with (peerHostGate.ts).
  peerPolicy?: PeerHostPolicy;
  claimAccept?: (userId: string, capabilityId: string, accepter: string) => Promise<boolean>;
}): Middleware {
  return async function cmcCapabilityResponseHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    const isResponseStream = streamIds.some((id: string) =>
      typeof id === 'string' && id.startsWith(C.NS_INTERNAL + ':responses:')
    );
    if (!isResponseStream) return next();

    // The actor's access is the capability access. Its clientData.cmc
    // carries the lifecycle state. Reject when not 'open'.
    const capabilityCd = context?.access?.clientData?.cmc?.capability;
    if (capabilityCd == null) {
      // No capability marker on the access: either this isn't a CMC
      // capability access or it was minted before the lifecycle field
      // existed. Legacy back-compat: pass through (the legacy
      // single-use-without-state-flip behaviour).
      return next();
    }
    const state = capabilityCd.state;
    if (state === 'consumed') {
      return next(deps.errors.invalidOperation(
        'Capability already accepted; the link is single-use and has been consumed',
        { id: CmcErrorIds.CAPABILITY_CONSUMED, stateChangedAt: capabilityCd.stateChangedAt }
      ));
    }
    if (state === 'invalidated') {
      return next(deps.errors.invalidOperation(
        'Capability has been invalidated by the requester; no new accepts allowed',
        { id: CmcErrorIds.CAPABILITY_INVALIDATED, stateChangedAt: capabilityCd.stateChangedAt }
      ));
    }
    // An accept from a platform this one does not exchange with is refused
    // before it claims the link, so the accepter's core learns it at once.
    // (`content.from` is unverified here; the handler judges it again.)
    const fromHost: unknown = event.content?.from?.host;
    if (event.type === C.ET_ACCEPT && deps.peerPolicy?.active === true && typeof fromHost === 'string') {
      const failure = peerHostGate.peerHostFailure(deps, fromHost, { userId: context?.user?.id ?? '', stage: 'claimed-identity', direction: 'inbound' });
      if (failure != null) {
        return next(deps.errors.forbidden(
          'This platform does not exchange with the accepting account\'s platform',
          { id: failure.reason, ...failure.detail }
        ));
      }
    }
    // Open-link mode same-patient re-click detection: when the access
    // is still 'open' and the incoming `content.from.{username, host}`
    // still holds a live relationship through this capability, reject
    // with `cmc-capability-already-accepted-by-you`. Lets the patient
    // app distinguish "I already clicked this" from "this is a fresh
    // invite still claimable by someone else." A subject whose
    // relationship was revoked can join again. `acceptedBy` arrays left on
    // older capability accesses are not consulted.
    const capabilityId = context?.access?.clientData?.cmc?.capabilityId;
    const userId = context?.user?.id;
    if (state === 'open' && capabilityCd.mode === 'open-link' && deps.mall != null &&
        typeof capabilityId === 'string' && typeof userId === 'string') {
      let live = null;
      try {
        live = await capabilityMod.findLiveRelationshipForCapability({
          userId, capabilityId, counterparty: event?.content?.from, deps: { mall: deps.mall },
        });
      } catch (err: unknown) {
        // Fail open: a lookup error must not lock subjects out of the link. A
        // same-subject re-accept that slips through heals the existing
        // relationship in place.
        deps.logger?.warn?.('cmc/capabilityResponseHook: relationship lookup failed', {
          capabilityId, error: String((err as Error)?.message || err),
        });
      }
      if (live != null) {
        return next(deps.errors.invalidOperation(
          'You have already accepted this open-link consent',
          { id: CmcErrorIds.CAPABILITY_ALREADY_ACCEPTED_BY_YOU, acceptedAt: live.created }
        ));
      }
    }
    // Single-use (the default for a link minted before modes): one accept takes
    // the link. A refusal does not consume it, so it takes no claim.
    if (state === 'open' && capabilityCd.mode !== 'open-link' && event.type === C.ET_ACCEPT &&
        deps.claimAccept != null && typeof capabilityId === 'string' && typeof userId === 'string') {
      const accepter = accepterClaimKey(event.content?.from);
      let claimed = true;
      try {
        claimed = await deps.claimAccept(userId, capabilityId, accepter);
      } catch (err: unknown) {
        deps.logger?.warn?.('cmc/capabilityResponseHook: accept claim failed, accept let through', {
          capabilityId, error: String((err as Error)?.message || err),
        });
      }
      if (!claimed) {
        return next(deps.errors.invalidOperation(
          'Capability already accepted; the link is single-use and another accept took it',
          { id: CmcErrorIds.CAPABILITY_CONSUMED }
        ));
      }
    }
    // 'open' (or any unknown future state): proceed.
    next();
  };
}

/**
 * The name a single-use claim is held in: the accept's `content.from`, lower
 * case (`username|host`). The write hook and an accept the retry loop runs
 * again (handleIncomingAccept) use the same, so a holder's re-run passes its
 * own claim. An accept naming no accepter claims the link for nobody (''):
 * any other accept is refused while it holds it, and so is a second one of
 * these.
 */
function accepterClaimKey (from: unknown): string {
  const f = from as { username?: unknown; host?: unknown } | null | undefined;
  return typeof f?.username === 'string' && typeof f?.host === 'string'
    ? f.username.toLowerCase() + '|' + f.host.toLowerCase()
    : '';
}

export { createCapabilityResponseHook, accepterClaimKey };
