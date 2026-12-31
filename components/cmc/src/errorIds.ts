/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: typed error-id catalogue.
 *
 * Stable, kebab-case `error.id` strings the plugin emits via the
 * trigger event's `content.failure.reason` and (where applicable)
 * via Pryv API error responses. Clients can pattern-match on these
 * strings to drive per-outcome UX without parsing English
 * `error.message`.
 *
 * Naming convention: `cmc-<subject>-<state>` (one id predates it:
 * `stale-access-id`, as accesses.update answers). Every id the plugin
 * records on a trigger (`content.failure.reason`, a revoke's
 * `deliveryFailure.reason`) or answers as an API error's `data.id` is listed
 * here; some handlers still write theirs as string literals of the same
 * value. Not listed: the retry loop's own verdicts on its internal records
 * (retryQueue.ts) and the reasons of internal helpers that are only logged.
 * Every new error.id the plugin introduces should land here first and be
 * referenced everywhere else via `CmcErrorIds.<NAME>`.
 *
 * Mirrored in `@pryv/cmc` (lib-js) as its `errorIds` export so client code
 * can import the same constants.
 */

const CmcErrorIds = {
  // --- Capability lifecycle ---
  // The capability URL/access could not be authenticated. Covers
  // "token never existed" + "token expired (past TTL)". The core answers
  // HTTP 403 for both (`invalid-access-token` for an unknown token,
  // `forbidden` for an expired one; 401 is accepted too) and the plugin
  // can't tell them apart without tombstones.
  CAPABILITY_INVALID: 'cmc-capability-invalid',
  // The capability was already accepted (single-use mode only: open-link
  // mode does not transition to 'consumed' on accept; a refusal does not
  // consume a link). Distinct from INVALID: the access still exists, the
  // write-hook detected `clientData.cmc.capability.state === 'consumed'`
  // (or another accepter's accept holding the link) and rejected the
  // accept or refusal. Lets the patient app show "you already accepted
  // this invite" instead of the generic "invite no longer valid".
  CAPABILITY_CONSUMED: 'cmc-capability-consumed',
  // The capability (the LINK / join mechanism) was explicitly
  // invalidated by the requester (`consent/invalidate-link-cmc`): an
  // open link closed to new patients, or a single-use invite withdrawn
  // before any accept. Already-established relationships (data-grant +
  // back-channel pairs minted before invalidation) are UNTOUCHED: they
  // continue to work for chat / system / revoke. Per-relationship
  // revocation uses the existing `consent/revoke-cmc` event, NOT this
  // error. Also reported when an accept re-run from the retry queue finds
  // its link's capability access gone.
  CAPABILITY_INVALIDATED: 'cmc-capability-invalidated',
  // Open-link mode same-patient re-click. A counterparty who still holds
  // a live relationship through this capability (a relationship access
  // carrying its `capabilityId`, matched on `{username, host}`) tried to
  // accept again through the same capability URL. The response-stream write-hook
  // rejects with this id so the patient app can show "you already
  // accepted this invite" instead of silently re-running the handler
  // (which would mint a duplicate back-channel).
  CAPABILITY_ALREADY_ACCEPTED_BY_YOU: 'cmc-capability-already-accepted-by-you',
  // Capability fetch timed out (network / peer down).
  CAPABILITY_TIMEOUT: 'cmc-capability-timeout',
  // The capability URL may not be called (private or reserved address,
  // http, redirect, oversized answer): permanent.
  CAPABILITY_DESTINATION_REFUSED: 'cmc-capability-destination-refused',
  // Capability resolved but the offer stream was empty: should not happen
  // in normal flow (the plugin pre-populates the offer at mint), so
  // surface a distinct id for ops.
  CAPABILITY_EMPTY: 'cmc-capability-empty',
  // Capability resolved but the offer stream held more than one event:
  // protocol invariant violation; ops investigation needed.
  CAPABILITY_MULTIPLE_OFFERS: 'cmc-capability-multiple-offers',
  // The capability read returned a response body larger than the hard
  // ceiling (a capability endpoint is trusted to return a single small
  // offer event; an oversize body is a resource-exhaustion / misdirected
  // fetch signal). The read is aborted and rejected rather than buffered.
  CAPABILITY_OFFER_TOO_LARGE: 'cmc-capability-offer-too-large',
  // Caller's numeric `request.expiresAt` resolves to a TTL outside the
  // bounds for the invite's mode: [60s, 30d] for single-use, >= 60s (no
  // upper bound) for open-link. Details carry `mode`, `minTtlSeconds`,
  // `maxTtlSeconds` (`null` for open-link). Plugin rejects the
  // createInvite at mint time. Caller should retry with a bounded value
  // or omit `expiresAt` to fall back to the 7-day default. `null` (no
  // expiry) is a separate case, see CAPABILITY_NO_EXPIRY_NOT_ALLOWED.
  CAPABILITY_TTL_OUT_OF_RANGE: 'cmc-capability-ttl-out-of-range',
  // Caller sent `request.expiresAt: null` (no expiry) on a single-use
  // invite. No expiry is only allowed for open-link. Remedy: set
  // `capability.mode: 'open-link'` or give a bounded `expiresAt`.
  CAPABILITY_NO_EXPIRY_NOT_ALLOWED: 'cmc-capability-no-expiry-not-allowed',
  // A `consent/request-cmc` with a capability written on no `:_cmc:apps:*`
  // stream by a token other than the account's personal one. Only the owner
  // may name the invite's app scope outside it; any other token writes the
  // request on its app's `:_cmc:apps:<app>[:...]` stream. HTTP 400, the
  // trigger is not stored.
  CAPABILITY_REQUEST_APP_SCOPE_REQUIRED: 'cmc-capability-request-app-scope-required',
  // The same request written by the personal token: its
  // `requesterMeta.appId`, which then names the invite's app scope
  // (`:_cmc:apps:<appId>`), is missing or is not an app code (lower-case
  // letters, digits and `-`, at most 100 characters, not `chats` or
  // `collectors`). HTTP 400, the trigger is not stored.
  CAPABILITY_REQUEST_APP_ID_INVALID: 'cmc-capability-request-app-id-invalid',

  // --- Trigger-event content shape ---
  // The accept-cmc or refuse-cmc trigger event's content omitted `capabilityUrl`.
  HANDLER_MISSING_CAPABILITY_URL: 'cmc-handler-missing-capability-url',
  // The trigger event's content omitted `capabilityId` (used by the
  // `consent/invalidate-link-cmc` handler).
  HANDLER_MISSING_CAPABILITY_ID: 'cmc-handler-missing-capability-id',
  // The offer event is missing the server-stamped `capabilityId`.
  HANDLER_OFFER_MISSING_CAPABILITY_ID: 'cmc-handler-offer-missing-capability-id',
  // The offer carries no `request.permissions` array (or it's empty).
  OFFER_EMPTY_PERMISSIONS: 'cmc-offer-empty-permissions',
  // The offer's `request.permissions` entries don't match the
  // accesses.create permission lexicon (stream or feature permission), or
  // the granted set holds an account-stream permission accesses.create
  // refuses (hidden or unknown stream, more than `read`).
  OFFER_INVALID_PERMISSIONS: 'cmc-offer-invalid-permissions',
  // The offer's `request.accessType` is neither "shared" (default) nor "app".
  OFFER_INVALID_ACCESS_TYPE: 'cmc-offer-invalid-access-type',
  // An accept trigger's `grantedPermissions` (consent downgrade) is
  // empty, malformed, or not a subset of the offer's permissions.
  GRANTED_PERMISSIONS_NOT_SUBSET: 'cmc-granted-permissions-not-subset',
  // The offer does not allow user choice (`request.allowUserChoice`
  // false/absent, the DEFAULT): an accept must grant the WHOLE
  // offered set or the request must be refused.
  USER_CHOICE_NOT_ALLOWED: 'cmc-consent-user-choice-not-allowed',
  // A `mandatory: true` offered entry is missing from the granted
  // subset (cherry-picking never extends to mandatory entries).
  MANDATORY_PERMISSION_REFUSED: 'cmc-mandatory-permission-refused',
  // The offer requires a verified email address
  // (`request.requireVerifiedEmail`) and the accepting account's primary
  // address is not proved. Reported on the accept trigger without detail;
  // nothing reaches the requester and the link stays open: a new accept
  // works once the address is proved.
  VERIFIED_EMAIL_REQUIRED: 'cmc-verified-email-required',

  // --- Handler routing ---
  // Dispatch invoked a handler with a trigger whose `.type` doesn't match.
  HANDLER_WRONG_TYPE: 'cmc-handler-wrong-type',
  // Handler threw an unexpected error not classified above.
  HANDLER_THREW: 'cmc-handler-threw',
  // readOfferViaCapability threw without a more specific id; also an offer
  // that holds a lone UTF-16 surrogate or a NUL, or is nested too deep (peerJson.ts),
  // the place named in the detail message. Retried, like an unreadable offer.
  HANDLER_OFFER_READ_FAILED: 'cmc-handler-offer-read-failed',

  // --- Counterparty resolution ---
  // The offer event doesn't carry enough information to derive the
  // counterparty's `{username, host}`. A requester core of this release
  // always stamps its identity on the offer (and refuses to mint without
  // it), so this comes from another server.
  HANDLER_COUNTERPARTY_UNKNOWN: 'cmc-handler-counterparty-unknown',
  // The counterparty's claimed identity (`{username, host}`) is not the one
  // the endpoint its traffic uses belongs to: the claimed host's platform
  // gives that user another endpoint, its `api` template is not anchored to
  // that host, its service information is unusable, the claim is malformed,
  // or the lookup destination may not be called. Accepter side (the accept
  // trigger) and requester side (the incoming accept); nothing is minted or
  // delivered. Detail `{ claimed, endpoint (no token), cause }`. Permanent.
  COUNTERPARTY_UNVERIFIED: 'cmc-counterparty-unverified',
  // The claimed host's service information could not be read (timeout,
  // network, 5xx, 404 on both well-known URLs). Nothing is minted or
  // delivered; retryable (the retry loop, or the person accepts again).
  COUNTERPARTY_VERIFICATION_UNAVAILABLE: 'cmc-counterparty-verification-unavailable',
  // `cmc.allowedPeerHosts` is set and the counterparty's host (or the host of
  // the URL the exchange starts from) is neither this platform's nor in it.
  // Checked before anything is read from that host, minted or delivered; a
  // revocation is never refused this way. On a trigger, and as the error id
  // of a counterparty's refused write (403). Detail `{ host, stage }`,
  // `stage`: `capability-url`, `claimed-identity`, `granted-endpoint`,
  // `relationship`. Permanent.
  PEER_HOST_NOT_ALLOWED: 'cmc-peer-host-not-allowed',
  // The verified counterparty's slug (`<username>--<host slug>`, which drops
  // a port and maps `.` to `-`) is the one of another counterparty of this
  // account: a live relationship (any scope), or the per-peer streams of this
  // scope, belong to a different exact identity. Accepter side (the accept
  // trigger) and requester side (the incoming accept); nothing is created,
  // minted or delivered. Detail `{ cause, counterparty, scopeStreamId }`,
  // `cause`: `live-relationship`, `anchor-stream`, `relationship-record`,
  // `own-identity`. The other identity is never in the detail. Permanent.
  COUNTERPARTY_IDENTITY_CONFLICT: 'cmc-counterparty-identity-conflict',
  // The same check could not be made (the accesses or the streams could not
  // be read). Nothing created; retried.
  COUNTERPARTY_CONFLICT_CHECK_FAILED: 'cmc-counterparty-conflict-check-failed',
  // The offer read through a capability URL is not in the offer stream of
  // its own capability (`:_cmc:_internal:offer:<capabilityId>`): it was not
  // minted by the requester's core. Permanent.
  CAPABILITY_OFFER_NOT_MINTED: 'cmc-capability-offer-not-minted',
  // Requester side: the granted access of an incoming accept, read with its
  // own token (`access-info`), is not the one the accepter's core minted for
  // this account (another role, another counterparty, another account, or a
  // token that opens nothing). Nothing is recorded or re-paired; permanent.
  // Detail `{ cause }`: `role`, `not-for-this-account`, `other-account`,
  // `token-invalid`, `invalid-endpoint`, `destination-refused`, `no-confirmer`.
  INCOMING_ACCEPT_GRANT_MISMATCH: 'cmc-incoming-accept-grant-mismatch',
  // The same check could not be made (the accepter's core unreachable, 5xx,
  // 408 / 429, an unreadable answer). Nothing recorded; retried.
  INCOMING_ACCEPT_GRANT_UNREADABLE: 'cmc-incoming-accept-grant-unreadable',
  // A back-channel delivery names another endpoint than the one the
  // relationship's counterparty was verified on. Nothing is stamped or ended.
  // Permanent.
  BACK_CHANNEL_ENDPOINT_MISMATCH: 'cmc-back-channel-endpoint-mismatch',
  // A `consent/request-cmc` with a capability: this core could not tell
  // which account writes it (its identity lookup failed). The trigger is not
  // stored; write it again.
  MINT_IDENTITY_UNAVAILABLE: 'cmc-mint-identity-unavailable',

  // --- Access mint (data-grant + back-channel) ---
  // mall.accesses.create rejected the payload.
  HANDLER_DATA_GRANT_CREATE_FAILED: 'cmc-handler-data-grant-create-failed',
  // The data-grant access name collided with an existing access AND the
  // deterministic uniquified retry collided too. Permanent: retrying
  // cannot converge; the accepter should pick a different accessName.
  HANDLER_DATA_GRANT_NAME_CONFLICT: 'cmc-handler-data-grant-name-conflict',
  // The created access did not return an `apiEndpoint`: wiring bug
  // (mallAccessesAdapter is supposed to stamp it; surface for ops).
  HANDLER_DATA_GRANT_NO_APIENDPOINT: 'cmc-handler-data-grant-no-apiendpoint',
  // Build of the data-grant payload threw before the access call.
  HANDLER_BUILD_DATA_GRANT_FAILED: 'cmc-handler-build-data-grant-failed',
  // The accept was written through an account delegation (a delegate token)
  // and that delegation no longer exists when the accept is processed (it
  // was detached in between, or the approving access is gone). No data grant
  // is left behind. Permanent: the delegation does not come back.
  HANDLER_DELEGATION_ENDED: 'cmc-handler-delegation-ended',
  // Back-channel access mint failed on the requester's side
  // (`handleIncomingAccept`, a create error other than a name already taken).
  BACK_CHANNEL_CREATE_FAILED: 'cmc-back-channel-create-failed',

  // --- Outbound delivery (peer POST) ---
  // outbound fetch to the peer threw an exception (network, DNS).
  HANDLER_DELIVERY_THREW: 'cmc-handler-delivery-threw',
  // Peer returned a non-retryable 4xx that is not one of the capability's
  // own refusals (CAPABILITY_REFUSAL_IDS, below, reported as such).
  HANDLER_DELIVERY_REJECTED: 'cmc-handler-delivery-rejected',
  // Peer returned 5xx, a timeout, or a network error: retryable.
  HANDLER_DELIVERY_FAILED: 'cmc-handler-delivery-failed',
  // A redelivery of an accept, after an attempt whose answer was lost, found
  // the link consumed (an open link: "already accepted by you") while the
  // grant has no back-channel yet: the first delivery may be the one that
  // took it, so the grant is kept and the pairing awaited by the next retry.
  // Retryable: a grant still unpaired when the retries run out is released
  // as for any final failure.
  HANDLER_ACCEPT_AWAITING_PAIRING: 'cmc-handler-accept-awaiting-pairing',
  // The peer's apiEndpoint may not be called (private or reserved address,
  // http, redirect, oversized answer): permanent.
  HANDLER_DESTINATION_REFUSED: 'cmc-handler-destination-refused',

  // --- Chat / system / revoke routing (per-handler) ---
  // The trigger stream-id is shaped right for the family (chats/
  // collectors) but doesn't parse as a chat/collector under
  // :_cmc:apps:<app>.
  CHAT_STREAM_NOT_CHAT: 'cmc-chat-stream-not-chat',
  // No counterparty-role access matched the parsed slug.
  CHAT_COUNTERPARTY_ACCESS_NOT_FOUND: 'cmc-chat-counterparty-access-not-found',
  // Counterparty access lacks `apiEndpoint` on `clientData.cmc.counterparty`.
  // Typically the two-phase access materialization hasn't finished:
  // see IMPLEMENTERS-GUIDE Step 4 "Two-phase access materialization".
  CHAT_NO_REMOTE_APIENDPOINT: 'cmc-chat-no-remote-apiendpoint',
  // Same as above for the chat stream-id.
  CHAT_NO_REMOTE_CHAT_STREAM: 'cmc-chat-no-remote-chat-stream',
  // The offer's `features.chat: false` was negotiated; the
  // counterparty access carries `clientData.cmc.features.chat ===
  // false`. handleChat rejects the send so the relationship's
  // feature contract is binding (not just documentary). Apps issuing
  // `cmc.sendChat(...)` against a feature-disabled relationship will
  // see this id. Also answered on the RECEIVING side, as an HTTP 403
  // `forbidden` with `data.id` set to this id, when a counterparty access
  // writes a `message/chat-cmc` directly (createCounterpartyFeatureGateHook).
  CHAT_DISABLED: 'cmc-chat-disabled',
  // Same as CHAT_DISABLED for system messaging
  // (`notification/alert-cmc` + `notification/ack-cmc`). The offer's
  // `features.systemMessaging: false` was negotiated; the
  // counterparty access carries
  // `clientData.cmc.features.systemMessaging === false`.
  // handleSystem rejects the send. Note: scope-request / scope-update
  // system events are protocol-level (not user messaging) and remain
  // permitted regardless of the flag. Also answered on the receiving side as
  // a 403 `forbidden` with this `data.id` for a direct counterparty write of
  // an alert / ack.
  SYSTEM_MESSAGING_DISABLED: 'cmc-system-messaging-disabled',
  // The accepter is the offer's requester: an account cannot consent to
  // itself (an open link opened while signed in as the requester).
  // handleAccept refuses before anything is provisioned or minted; the accept
  // trigger is marked failed with this reason.
  SELF_ACCEPT_FORBIDDEN: 'cmc-self-accept-forbidden',

  // --- Forge-prevention on accesses.* HTTP routes ---
  // User code attempted to write under the `clientData.cmc` namespace
  // via the api-server accesses.create / accesses.update routes. That
  // namespace is plugin-owned end-to-end (role, appCode, counterparty,
  // capability, requestEventId, features): the CMC plugin populates it
  // via mall.accesses.create / mall.accesses.update during handshake.
  // Allowing user-supplied values would let a malicious app forge a
  // counterparty role on its own access, bypassing the handshake
  // entirely. Reject up-front.
  CLIENTDATA_CMC_FORBIDDEN: 'cmc-clientdata-cmc-forbidden',
  // accesses.create (or an accesses.update changing the name) with a name of
  // the form the plugin gives a relationship's accesses
  // (`C.isDerivedAccessName`), whether an access holds it or not. Answered
  // 400 `invalid-operation` with this `data.id`, for every token.
  RESERVED_ACCESS_NAME: 'cmc-reserved-access-name',
  // An app or shared access tried to write a protocol record outside the
  // plugin's own paths: an events.update that touches an event on
  // `:_cmc:inbox` or `:_cmc:_internal:*` (moving it in or out, or rewriting
  // one already there), that changes the type to or from a CMC type, or an
  // events.create into `:_cmc:_internal:*` other than the capability's own
  // responses stream. Under `:_cmc:_internal:*`, whatever the token (a
  // personal one included). Answered 403 `forbidden` with this `data.id`.
  PROTECTED_EVENT_WRITE: 'cmc-protected-event-write',
  // A counterparty access (the peer's token on this account) tried to update,
  // trash, delete or change the attachments of a chat or system message, or
  // of an event on a `chats` / `collectors` stream, that it did not create.
  // Answered 403 `forbidden` with this `data.id`; nothing changes.
  COUNTERPARTY_NOT_AUTHOR: 'cmc-counterparty-not-author',
  // An access (any, the personal one included) tried to create (or update) an
  // access with a permission under `:_cmc:_internal` (the capability offers and
  // responses, the retry queue, the member ledger): a hidden region, no
  // permission shows it. Answered 403 `forbidden` with this `data.id` by the
  // platform's hidden-region grant guard.
  PROTECTED_STREAM_GRANT: 'cmc-protected-stream-grant',

  // --- Token-class gate on accept/scope-update triggers ---
  // The events.create trigger for consent/accept-cmc or
  // consent/scope-update-cmc was written by a non-personal access (app or
  // shared; the capability and counterparty accesses the plugin uses for
  // its own deliveries excepted). These triggers mint or widen local
  // accesses on the user's account; a personal token is required so the
  // user is provably present + authenticated at the moment of acceptance /
  // scope change. (A revoke is not gated this way: see REVOKE_FORBIDDEN.)
  // Apps without a personal token should hand off to app-web-user-account
  // via @pryv/cmc.requestAccept (or the scope-update helper): the user
  // authenticates in app-web-user-account, the personal token writes the
  // trigger, and the result returns to the app via popup postMessage or
  // returnUrl.
  ACCEPT_REQUIRES_PERSONAL_TOKEN: 'cmc-accept-requires-personal-token',

  // --- Chain-check failure inside handleAccept ---
  // Defense-in-depth: even if the access-gate above passes (e.g. a
  // hypothetical future path bypasses it), handleAccept now invokes
  // context.access.canCreateAccess(dataGrantPayload) before
  // mall.accesses.create, mirroring the chain check the api-server's
  // accesses.create route enforces. A non-personal context with
  // permissions narrower than the offer's would land here.
  INSUFFICIENT_PERMISSIONS: 'cmc-insufficient-permissions',

  // --- Revoke permission failure (write gate and handleRevoke) ---
  // The trigger-writing access may not revoke the target relationship
  // access: it may not delete it per the standard
  // AccessLogic.canDeleteAccess rule (which honours the `selfRevoke`
  // feature permission on the target accesses), and it is not an app
  // access holding `contribute` or `manage` on the relationship's scope.
  // Examples: a shared access that isn't itself the target trying to
  // revoke; an app token without that scope that didn't create the
  // target; an access with selfRevoke=forbidden trying to self-revoke.
  // Answered 403 `forbidden` with this `data.id` at write; on the trigger
  // when judged again at dispatch.
  REVOKE_FORBIDDEN: 'cmc-revoke-forbidden',
  // --- Revoke delivery outcomes (reported on the trigger, not thrown) ---
  // The local revocation succeeded but the counterparty could NOT be told,
  // because this side holds no endpoint for them: the relationship access
  // carries neither `counterparty.apiEndpoint` nor `backChannelApiEndpoint`.
  // That endpoint is only stored once the back-channel handshake completes,
  // so a relationship whose handshake never finished can never deliver a
  // revoke: retrying does not help, the missing precondition does.
  // Surfaced so a caller stops reading `status: 'completed'` as "the peer
  // knows".
  REVOKE_NO_PEER_ENDPOINT: 'cmc-revoke-no-peer-endpoint',
  // Delivery was attempted (endpoint present) and failed after the bounded
  // in-request retries: peer down, network, or a 4xx rejection.
  REVOKE_DELIVERY_FAILED: 'cmc-revoke-delivery-failed',
  // The local delete of the relationship access threw and the access is
  // still there: the revocation did not take effect on this side, so the
  // trigger fails instead of reading `completed`. Retryable (a storage
  // hiccup): the retry resolves the surviving access by the trigger's
  // `accessId` and deletes it again, without re-delivering to a peer the
  // previous attempt reached (`detail.peerNotified`).
  REVOKE_DELETE_FAILED: 'cmc-revoke-delete-failed',

  // --- Scope-update (response to a collector's scope request) ---
  // A `consent/scope-update-cmc` carrying `scopeRequestEventId` is resolved
  // against the request as it ARRIVED on this account: the target grant and
  // the permission set come from that request, never from the client.
  // No `consent/scope-request-cmc` with that id exists on this account (the
  // id is typically the collector-side one, which lives on another account).
  SCOPE_REQUEST_NOT_FOUND: 'cmc-scope-request-not-found',
  // The request was not written by a counterparty grant that serves the
  // request's own collectors stream: user-authored, or bound to another
  // relationship.
  SCOPE_REQUEST_NOT_FROM_PEER: 'cmc-scope-request-not-from-peer',
  // The answer was written on a different collectors stream than the request,
  // so applying and notifying would address two different relationships.
  SCOPE_REQUEST_STREAM_MISMATCH: 'cmc-scope-request-stream-mismatch',
  // The request carried `expires` and it is in the past.
  SCOPE_REQUEST_EXPIRED: 'cmc-scope-request-expired',
  // The request was already answered by another trigger.
  SCOPE_REQUEST_ALREADY_ANSWERED: 'cmc-scope-request-already-answered',
  // The stored request no longer validates (no usable `newPermissions`).
  SCOPE_REQUEST_INVALID: 'cmc-scope-request-invalid',
  // An explicit `accessId` names an access that is not a CMC counterparty
  // grant. This trigger only adjusts relationship grants.
  SCOPE_UPDATE_TARGET_NOT_COUNTERPARTY: 'cmc-scope-update-target-not-counterparty',
  // An explicit `accessId` names a counterparty grant that does not serve the
  // collectors stream the trigger was written on (the peer notified would not
  // be the one whose grant changed).
  SCOPE_UPDATE_TARGET_STREAM_MISMATCH: 'cmc-scope-update-target-stream-mismatch',
  // The scope update names its grant (`accessId`) with a serial that is not
  // the current one (the grant was updated since), as `stale-resource` does
  // on accesses.update. Nothing changed; read the access again. Detail
  // `{ accessId, currentSerial }`. Permanent. (The id the guide documents.)
  SCOPE_UPDATE_TARGET_STALE: 'stale-access-id',
  // The trigger names nothing that can be applied (no request reference and
  // no `newPermissions`).
  SCOPE_UPDATE_NOTHING_TO_APPLY: 'cmc-scope-update-nothing-to-apply',
  // The grant update itself failed.
  SCOPE_UPDATE_LOCAL_APPLY_FAILED: 'cmc-scope-update-local-apply-failed',
  // The grant changed, but accesses the counterparty made through it could
  // not all be narrowed with it: not reported as applied, retried. Detail
  // `{ accessId, accessIds }`.
  SCOPE_UPDATE_NARROWING_INCOMPLETE: 'cmc-scope-update-narrowing-incomplete',
  // A scope update carried `features` other than exactly `{ reach: false }`
  // (a feature is turned off by a scope update, never on, and only reach),
  // or turned reach off from the requesting side. 4xx at write.
  SCOPE_UPDATE_FEATURE_REFUSED: 'cmc-scope-update-feature-refused',
  // Reach was turned off on the grant, but reach children it created could
  // not all be deleted: retried. Detail `{ accessId, accessIds }`.
  SCOPE_UPDATE_REACH_CHILDREN_LEFT: 'cmc-scope-update-reach-children-left',

  // --- Relationship reach (cmc.reachRoster / cmc.reachId / cmc.reachAccess) ---
  // `cmc:reach:enabled` is false on this core (400).
  REACH_DISABLED: 'cmc-reach-disabled',
  // The caller, or its principal (the grant of an OAuth session), may not
  // reach relationships (403, `forbidden` with this `data.id`).
  REACH_FORBIDDEN: 'cmc-reach-forbidden',
  // One answer, with no detail, for every "this caller cannot reach this
  // entry now" (400).
  REACH_UNAVAILABLE: 'cmc-reach-unavailable',
  // One counterparty in several anchored scopes: `scope` is required (400).
  REACH_SCOPE_REQUIRED: 'cmc-reach-scope-required',
  // The asked permissions are not read entries within the grant (400).
  REACH_PERMISSIONS_NOT_SUBSET: 'cmc-reach-permissions-not-subset',
  // `expireAfter` outside [minTtl, maxTtl] (400).
  REACH_EXPIRY_OUT_OF_RANGE: 'cmc-reach-expiry-out-of-range',
  // A budget of the principal is spent, or a call for the same access is in
  // flight (429, `Retry-After`).
  REACH_RATE_LIMITED: 'cmc-reach-rate-limited',
  REACH_IN_FLIGHT: 'cmc-reach-in-flight',
  // The accepting core could not be reached (503), or refused the create
  // with another error (502, `data: { peerErrorId, httpStatus }`).
  REACH_PEER_UNREACHABLE: 'cmc-reach-peer-unreachable',
  REACH_PEER_REJECTED: 'cmc-reach-peer-rejected',
  // Accepting core, accesses.create through a consent grant: a reach stamp
  // refused (403, `data.reason`: `disabled`, `reach-off`), malformed (400),
  // or missing on a relationship with reach (403).
  REACH_STAMP_REFUSED: 'cmc-reach-stamp-refused',
  REACH_STAMP_INVALID: 'cmc-reach-stamp-invalid',
  STAMP_REQUIRED: 'cmc-stamp-required',
  // Accepting core, accesses.update of a reach access by another access than
  // the personal one, changing its permissions or its expiry (403).
  REACH_CHILD_UPDATE_REFUSED: 'cmc-reach-child-update-refused',

  // --- Group accounts: membership offers (refused at write and at accept) ---
  // A `consent/request-cmc` with `request.membership: true` asked for more
  // than a membership may hold on the group account: a permission outside the
  // user-creatable `:_cmc:apps:<app>[:<path>]` streams (the inbox, `*`, a
  // chats / collectors leaf), a level above `contribute`, a feature
  // permission, or `accessType: 'app'`. 4xx at write; `failed` at accept.
  MEMBERSHIP_PERMISSIONS_INVALID: 'cmc-membership-permissions-invalid',

  // --- Group accounts: member access mint, refused at write (4xx) ---
  // The writer of a `consent/member-access-cmc` is not a membership access
  // (`clientData.cmc.role === 'member'`); personal and delegate tokens are
  // refused too, since a member identity comes from the membership access.
  MEMBER_ACCESS_NOT_MEMBER: 'cmc-member-access-not-member',
  // No relationship with `content.counterparty` is held under the scope asked.
  MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND: 'cmc-member-access-relationship-not-found',
  // The scope asked is not the trigger's stream or a descendant of it.
  MEMBER_ACCESS_SCOPE_OUTSIDE_MEMBERSHIP: 'cmc-member-access-scope-outside-membership',
  // The permissions asked are not stream permissions, or exceed what the
  // group offered the patient; also the patient core's `forbidden` answer to
  // the create (the grant is the real bound).
  MEMBER_ACCESS_PERMISSIONS_NOT_SUBSET: 'cmc-member-access-permissions-not-subset',
  // `expireAfter` outside [`cmc:memberAccess:minTtl`, `cmc:memberAccess:maxTtl`].
  MEMBER_ACCESS_EXPIRY_OUT_OF_RANGE: 'cmc-member-access-expiry-out-of-range',
  // A budget of this membership is spent, for the whole core: the requests
  // (`askBurst`, then `askRatePerMinute`; every ask counts, a re-ask of a
  // live access included) or the new member accesses (`mintBurst`, then
  // `ratePerMinute`; a re-ask answered with a live access does not count).
  // Answered 429 `too-many-attempts` with a `Retry-After` header and
  // `error.data.retryAfterSeconds` (this id in `error.data.id`). An ask the
  // gate admitted as a probable reuse that needed a new access after all
  // fails its trigger with this id and `retryAfterMs` in the detail (the
  // unit of the other waits recorded on the trigger).
  MEMBER_ACCESS_RATE_LIMITED: 'cmc-member-access-rate-limited',
  // The chat budget of this membership is spent, for the whole core
  // (`chatBurst`, then `chatRatePerMinute`): a member's reply on a patient chat
  // stream. Answered 429 `too-many-attempts` with a `Retry-After` header and
  // `error.data.retryAfterSeconds`; nothing is stored.
  MEMBER_CHAT_RATE_LIMITED: 'cmc-member-chat-rate-limited',
  // A mint for the same (membership, relationship) is in flight on this
  // worker. Ask again shortly.
  MEMBER_ACCESS_IN_FLIGHT: 'cmc-member-access-in-flight',
  // Patient side: an `accesses.create` through a delegable (`app`) consent
  // grant carried a `clientData.cmc` that is not exactly the member stamp
  // `{ role: 'member-child', member: { username, host } }`. Distinct from
  // CLIENTDATA_CMC_FORBIDDEN (which an older core answers for any
  // `clientData.cmc`) so the group's core can tell an older core from a bug.
  MEMBER_STAMP_INVALID: 'cmc-member-stamp-invalid',

  // --- Group accounts: member access mint, reported on the trigger ---
  // The relationship grant is a plain `shared` access: it cannot create
  // accesses on the patient's account (the offer needs `accessType: 'app'`).
  MEMBER_ACCESS_GRANT_NOT_DELEGABLE: 'cmc-member-access-grant-not-delegable',
  // The patient core refused the mint (4xx); detail `{ peerErrorId, httpStatus }`.
  MEMBER_ACCESS_PEER_REJECTED: 'cmc-member-access-peer-rejected',
  // The patient core could not be reached (5xx, network, timeout). Ask again shortly.
  MEMBER_ACCESS_PEER_UNREACHABLE: 'cmc-member-access-peer-unreachable',
  // The membership ended while the mint was in progress; the child was deleted.
  MEMBER_ACCESS_MEMBERSHIP_GONE: 'cmc-member-access-membership-gone',
  // A mint re-dispatched from the retry queue: the token would reach nobody.
  MEMBER_ACCESS_NOT_RETRYABLE: 'cmc-member-access-not-retryable',
  // A sweep left at least one child it could not delete (patient core down);
  // the child's own expiry bounds its life.
  MEMBER_REVOKE_RESIDUAL: 'cmc-member-revoke-residual',
  // A chat or user alert between a member and the group through the
  // membership access: not supported in this release. Also a member's chat
  // that is not a reply on a patient chat stream of its teams (its own slug,
  // another membership's, a `create-only` membership there), and any chat
  // update by a membership (403 at write, `data.reason` says which).
  MEMBER_CHANNEL_NOT_SUPPORTED: 'cmc-member-channel-not-supported',
  // `consent/invalidate-link-cmc` written on a stream that does not hold the
  // invite it names (or the invite cannot be found to tell).
  INVALIDATE_LINK_SCOPE_MISMATCH: 'cmc-invalidate-link-scope-mismatch',
  // An offer asks a stream the plugin manages on the accepter's account
  // (the inbox, the internal subtree, a chats / collectors leaf).
  OFFER_STREAM_NOT_OFFERABLE: 'cmc-offer-stream-not-offerable',
  // An accept re-dispatched (retry queue) whose consent already ended: its
  // trigger carries `withdrawal` (its grant deleted, revoked or replaced), or
  // the person accepted again since for the same counterparty and scope (a
  // newer grant exists). Nothing is minted or delivered; permanent.
  ACCEPT_WITHDRAWN: 'cmc-accept-withdrawn',
  // Requester side: an accept received before the one the relationship is
  // paired with (a later accept replaced it), refused; permanent.
  INCOMING_ACCEPT_SUPERSEDED: 'cmc-incoming-accept-superseded',
  // Requester side: the record kept for an accept received through an invite
  // link while it is handled. Read as the previous attempt's reason when the
  // retry loop finishes an accept whose handling was cut (a worker stopped or
  // crashed); retryable.
  INCOMING_ACCEPT_UNFINISHED: 'cmc-incoming-accept-unfinished',
  // Requester side: an accept retried from the queue found its single-use
  // link claimed by another accepter's accept being handled. Nothing written;
  // retried (the next attempt meets an open link, or a consumed one).
  INCOMING_ACCEPT_LINK_CLAIMED: 'cmc-incoming-accept-link-claimed',
  // Requester side: an accept retried from the queue could not read its
  // link's capability access (a storage error, or the relationships it is
  // judged against). Nothing written; retried.
  INCOMING_ACCEPT_CAPABILITY_UNREADABLE: 'cmc-incoming-accept-capability-unreadable',

  // --- Ids recorded on a trigger, listed for completeness ---
  // Dispatch: the handler failed without naming a reason.
  DISPATCH_HANDLER_FAILED: 'cmc-dispatch-handler-failed',
  // Dispatch: the handler threw. Retryable.
  DISPATCH_HANDLER_THREW: 'cmc-dispatch-handler-threw',
  // Dispatch: this account's own identity (`{ username, host }`) could not be
  // resolved. Retryable.
  DISPATCH_SELF_IDENTITY_FAILED: 'cmc-dispatch-self-identity-failed',
  // `consent/invalidate-link-cmc`, or a refuse delivered through an invite
  // link (requester side): no capability access of this account carries the
  // `capabilityId` named (never minted here, or deleted since). Permanent.
  // Earlier releases recorded it as `capability-access-not-found`.
  CAPABILITY_ACCESS_NOT_FOUND: 'cmc-capability-access-not-found',
  // `consent/invalidate-link-cmc`: the capability could not be flipped to
  // `invalidated` (detail `cause`). The link stays open.
  INVALIDATE_LINK_FAILED: 'cmc-invalidate-link-failed',
  // Requester side: a refuse delivered through an invite link carries no
  // `capabilityId`. Permanent.
  INCOMING_REFUSE_MISSING_CAPABILITY_ID: 'cmc-incoming-refuse-missing-capability-id',
  // Accepter side, retry only: the accept trigger as stored could not be read
  // (storage error). Retryable.
  HANDLER_TRIGGER_UNREADABLE: 'cmc-handler-trigger-unreadable',
  // Accepter side, retry only: the grant of an accept the person replaced
  // since (a newer accept of the same relationship) could not be deleted.
  // Retryable.
  HANDLER_REPLACED_GRANT_DELETE_FAILED: 'cmc-handler-replaced-grant-delete-failed',
  // Accepter side, retry only: the account's accesses could not be read to
  // judge again the access that wrote the accept (storage error). Retryable.
  HANDLER_WRITER_UNREADABLE: 'cmc-handler-writer-unreadable',
  // Requester side, an accept received through an invite link
  // (`handleIncomingAccept`):
  //   - not a `consent/accept-cmc` (defensive);
  INCOMING_ACCEPT_WRONG_TYPE: 'cmc-incoming-accept-wrong-type',
  //   - no `grantedAccess.apiEndpoint`;
  INCOMING_ACCEPT_NO_GRANTED_APIENDPOINT: 'cmc-incoming-accept-no-granted-apiendpoint',
  //   - no usable `from` (`{ username, host }`);
  INCOMING_ACCEPT_FROM_MISSING: 'cmc-incoming-accept-from-missing',
  //   - `content.capabilityId` names another capability than the responses
  //     stream it arrived on. Permanent;
  INCOMING_ACCEPT_CAPABILITY_MISMATCH: 'cmc-incoming-accept-capability-mismatch',
  //   - the scope of the invite it answers could not be read. Retryable;
  INCOMING_ACCEPT_SCOPE_LOOKUP_FAILED: 'cmc-incoming-accept-scope-lookup-failed',
  //   - an anchor stream (chats / collectors) could not be created. Retryable;
  INCOMING_ACCEPT_ANCHOR_STREAM_CREATE_FAILED: 'cmc-incoming-accept-anchor-stream-create-failed',
  //   - the back-channel access name is taken, yet no access holds it;
  INCOMING_ACCEPT_BACK_CHANNEL_DUPLICATE_BUT_NOT_FOUND: 'cmc-incoming-accept-back-channel-duplicate-but-not-found',
  //   - the relationship access holding that name could not be updated to
  //     the new grant (detail `accessId`). Nothing consumed. Retryable;
  INCOMING_ACCEPT_BACK_CHANNEL_UPDATE_FAILED: 'cmc-incoming-accept-back-channel-update-failed',
  //   - the time of the accept could not be read while the relationship is
  //     paired with a stamped accept (a storage error). Retryable;
  INCOMING_ACCEPT_AGE_UNREADABLE: 'cmc-incoming-accept-age-unreadable',
  //   - it names a counterparty whose relationship was made with another
  //     endpoint. Permanent.
  INCOMING_ACCEPT_COUNTERPARTY_ENDPOINT_MISMATCH: 'cmc-incoming-accept-counterparty-endpoint-mismatch',
  // Accepter side, a `consent/back-channel-cmc` on `:_cmc:inbox`
  // (`handleIncomingBackChannel`):
  //   - not that type, or not on `:_cmc:inbox`. Permanent;
  BACK_CHANNEL_WRONG_TYPE: 'cmc-back-channel-wrong-type',
  BACK_CHANNEL_WRONG_STREAM: 'cmc-back-channel-wrong-stream',
  //   - no usable `from`, or no `apiEndpoint`;
  BACK_CHANNEL_FROM_MISSING: 'cmc-back-channel-from-missing',
  BACK_CHANNEL_NO_APIENDPOINT: 'cmc-back-channel-no-apiendpoint',
  //   - no data grant of this account matches it;
  BACK_CHANNEL_DATA_GRANT_NOT_FOUND: 'cmc-back-channel-data-grant-not-found',
  //   - the data grant could not be stamped. Retryable;
  BACK_CHANNEL_UPDATE_FAILED: 'cmc-back-channel-update-failed',
  //   - a grant this pairing replaces could not be ended (detail
  //     `failedAccessIds`). Retryable;
  BACK_CHANNEL_REPLACE_FAILED: 'cmc-back-channel-replace-failed',
  //   - wiring faults of the storage layer (no read, no update).
  BACK_CHANNEL_MALL_NO_GET: 'cmc-back-channel-mall-no-get',
  BACK_CHANNEL_MALL_NO_UPDATE: 'cmc-back-channel-mall-no-update',
  // System channel (alert, ack, scope request, scope update):
  //   - the trigger is on no `...:collectors:<slug>` stream;
  SYSTEM_STREAM_NOT_COLLECTOR: 'cmc-system-stream-not-collector',
  //   - no relationship access matches the stream;
  SYSTEM_COUNTERPARTY_ACCESS_NOT_FOUND: 'cmc-system-counterparty-access-not-found',
  //   - the relationship holds no peer endpoint, or no peer collectors
  //     stream, yet (handshake not complete).
  SYSTEM_NO_REMOTE_APIENDPOINT: 'cmc-system-no-remote-apiendpoint',
  SYSTEM_NO_REMOTE_COLLECTOR_STREAM: 'cmc-system-no-remote-collector-stream',
  // Revoke: the trigger names neither a counterparty (by its stream) nor an
  // `accessId`; or no relationship access matches. Permanent.
  REVOKE_COUNTERPARTY_MISSING: 'cmc-revoke-counterparty-missing',
  REVOKE_COUNTERPARTY_ACCESS_NOT_FOUND: 'cmc-revoke-counterparty-access-not-found',
  // Revoke, in `deliveryFailure.reason`: the delivery to the peer threw.
  REVOKE_DELIVERY_THREW: 'cmc-revoke-delivery-threw',

  // --- API error ids (`error.data.id`) of the plugin's write hooks ---
  // The content of a CMC event does not validate (detail `errors`).
  INVALID_EVENT_CONTENT: 'cmc-invalid-event-content',
  // `:_cmc:inbox`: written by an access that is no relationship access, or
  // an event type the inbox does not take. EVENT_TYPE_NOT_ALLOWED also
  // refuses a `consent/refuse-cmc` a relationship access writes on any other
  // stream (cmcAcceptAccessGate.ts).
  NOT_COUNTERPARTY: 'cmc-not-counterparty',
  EVENT_TYPE_NOT_ALLOWED: 'cmc-event-type-not-allowed',
  // A relationship access with no stored counterparty identity wrote a CMC
  // event (wiring fault, surface for ops).
  COUNTERPARTY_IDENTITY_MISSING: 'cmc-counterparty-identity-missing',
  // A stream created under, or moved into, a plugin-managed region of
  // `:_cmc:`; a reserved stream deleted.
  RESERVED_STREAM: 'cmc-reserved-stream',
  RESERVED_STREAM_UNDELETABLE: 'cmc-reserved-stream-undeletable',
  // A `consent/request-cmc` with a capability: the mint failed, or the call
  // carries no account.
  MINT_FAILED: 'cmc-mint-failed',
  MINT_MISSING_USER: 'cmc-mint-missing-user',
} as const;

type CmcErrorId = (typeof CmcErrorIds)[keyof typeof CmcErrorIds];

// The capability's own refusals of an accept or a refusal (write-hook verdicts
// on a still valid access). The accepter's accept or refuse trigger reports
// these as its failure reason rather than the generic
// HANDLER_DELIVERY_REJECTED; all are permanent.
const CAPABILITY_REFUSAL_IDS: ReadonlySet<string> = new Set([
  CmcErrorIds.CAPABILITY_CONSUMED,
  CmcErrorIds.CAPABILITY_INVALIDATED,
  CmcErrorIds.CAPABILITY_ALREADY_ACCEPTED_BY_YOU,
]);

export { CmcErrorIds, CAPABILITY_REFUSAL_IDS };
export type { CmcErrorId };
