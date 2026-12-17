/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: reserved stream-id namespace + event-type
 * constants.
 *
 * Stream-id model:
 *
 *   :_delegation:                              reserved root
 *     :_delegation:_internal                   plugin-internal hidden region
 *       :_delegation:_internal:delegates       B-side (controlled account): the
 *                                              delegates controlling it (anchors)
 *       :_delegation:_internal:controlled      A-side (delegate): the accounts
 *                                              it controls (mirrors)
 *
 * The handshake and control channels carry no per-relationship streams: the
 * marker accesses (invite-capability / control / notify) hold NO permissions,
 * so there is nothing to reach and no per-relationship stream-id to build.
 *
 * The WHOLE `:_delegation:*` namespace is plugin-owned end-to-end. Unlike the
 * cross-account messaging namespace, there is no user-creatable region: user
 * code may neither create, delete, nor write anywhere under `:_delegation:`.
 * The plugin writes via the data-access layer (mall); the guard hooks
 * (hooks.ts) reject any attempt to reach the namespace via the generic
 * api-server routes.
 *
 * Design lock: delegation is a plugin (stream-id-namespace owner + guard
 * write-hooks), NOT a new storage engine. All `:_delegation:*` state lives in
 * standard per-user storage.
 */
import { DelegationErrorIds } from './errorIds.ts';

// --- Reserved root + plugin-managed parent stream-ids ---
//
// All `:_delegation:*` identifiers compose from NS. Changing NS alone updates
// every constant + every helper that builds a stream-id, and every
// classification predicate below picks up the new prefix automatically.

const NS = ':_delegation:';
const NS_INTERNAL = NS + '_internal';

// --- Role stream-id builders ---

/** `:_delegation:_internal:delegates`: B-side anchor parent. */
function delegatesStreamId (): string {
  return NS_INTERNAL + ':delegates';
}

/** `:_delegation:_internal:controlled`: A-side mirror parent. */
function controlledStreamId (): string {
  return NS_INTERNAL + ':controlled';
}

// The root and the internal parent. `store.ensureParents` provisions them,
// with the two role streams above, on a delegation-using account.
const RESERVED_PARENT_STREAM_IDS = [
  NS,
  NS_INTERNAL,
];

// --- Classification predicates ---

// The mall addresses the local store by a `:local:` id prefix: `:local:<id>`
// resolves to the same stream as `<id>`. Every predicate canonicalises first,
// so a store-prefixed alias is judged as the reserved id it resolves to and
// cannot slip past a raw-string guard.
const LOCAL_STORE_PREFIX = ':local:';

/** Strip any leading `:local:` store prefix(es), returning the canonical id. */
function canonicalLocalStreamId (streamId: unknown): string | unknown {
  if (typeof streamId !== 'string') return streamId;
  let id = streamId;
  while (id.startsWith(LOCAL_STORE_PREFIX)) id = id.slice(LOCAL_STORE_PREFIX.length);
  return id;
}

/** Does this stream-id live anywhere under the `:_delegation:` namespace? */
function isDelegationStreamId (id: string): boolean {
  const canonical = canonicalLocalStreamId(id);
  if (typeof canonical !== 'string') return false;
  return canonical === ':_delegation' || canonical.startsWith(NS);
}

/**
 * True for any stream-id under the plugin-internal subtree
 * (`:_delegation:_internal`, `:_delegation:_internal:*`). Used by the write
 * guards; reads are kept out of the subtree by the hidden region below.
 */
function isDelegationInternalStreamId (id: string): boolean {
  const canonical = canonicalLocalStreamId(id);
  if (typeof canonical !== 'string') return false;
  return canonical === NS_INTERNAL || canonical.startsWith(NS_INTERNAL + ':');
}

// --- Hidden region ---

/**
 * The plugin-internal subtree as a hidden region (see
 * business/src/streams/hiddenRegions.ts): no API read returns it, to any
 * access, whether the plugin is active or not (its records stay once it is
 * turned off), and a permission inside it is never granted through the API
 * (403 `delegation-protected-stream-grant`). No API write reaches it either:
 * an event write answers 400 `delegation-reserved-stream`, active or not. No
 * read nor write exception.
 */
const HIDDEN_REGION = Object.freeze({
  owner: 'delegation',
  root: NS_INTERNAL,
  grantErrorId: DelegationErrorIds.PROTECTED_STREAM_GRANT,
  eventWriteRefusal: Object.freeze({ id: DelegationErrorIds.RESERVED_STREAM, kind: 'invalidOperation' as const }),
});

// --- Event-type constants ---

// Common prefix for every delegation-owned event type. User code may not
// write ANY `delegation/*` event via the generic events routes: the plugin
// writes the namespace itself.
const ET_PREFIX = 'delegation/';

// B-side anchor: the delegate record on the controlled account.
const ET_ANCHOR = 'delegation/delegate';
// A-side mirror: the controlled-account record on the delegate's account.
const ET_MIRROR = 'delegation/controlled';

const ALL_EVENT_TYPES = [ET_ANCHOR, ET_MIRROR];
const ALL_EVENT_TYPES_SET = new Set(ALL_EVENT_TYPES);

/**
 * True if the given event type is one the delegation plugin owns as a known
 * anchor/mirror type. Note the write-guard additionally blocks any
 * `delegation/*`-prefixed type (see ET_PREFIX) so future types stay reserved
 * even before they are enumerated here.
 */
function isDelegationEventType (type: unknown): boolean {
  return typeof type === 'string' && ALL_EVENT_TYPES_SET.has(type);
}

// --- clientData discriminators + statuses ---

// The `kind` field discriminating a `clientData.delegation` payload.
const CLIENTDATA_KIND = {
  CONTROL: 'control',
  DELEGATE_PAT: 'delegate-pat',
  INVITE_CAPABILITY: 'invite-capability',
  NOTIFY: 'notify',
  // Stamped by the server on an access created while authenticated by a
  // delegate PAT: the access lives on the controlled account but was granted
  // by the delegate. Never client-supplied (forge hooks).
  DELEGATED_CHILD: 'delegated-child',
} as const;

// The app id of a delegate token (the name of its session and of its personal
// access on the controlled account) is `delegation:<delegate>@<hostSlug>`. The
// prefix is reserved: a sign-in or a registration naming such an app id is
// refused, or the account would be handed the live token of its delegate (the
// sign-in matches the session by account and app id).
const DELEGATE_APP_ID_PREFIX = 'delegation:';

/** True when `appId` is a delegate token's app id (any case). */
function isReservedAppId (appId: unknown): boolean {
  return typeof appId === 'string' && appId.toLowerCase().startsWith(DELEGATE_APP_ID_PREFIX);
}

// Relationship lifecycle statuses.
const STATUS = {
  INVITE: 'invite',
  ACTIVE: 'active',
  STALE: 'stale',
} as const;

// How a relationship was made (see model.ts `DelegationOrigin`).
const ORIGIN = {
  CREATED: 'created',
  ATTACHED: 'attached',
} as const;

// The author (`modifiedBy`) the plugin records on the events it updates
// itself: the platform's reserved access id, never the id of a real access.
const SYSTEM_ACCESS_ID = 'system';

// --- Reads of an account's delegation records ---

// Records one read returns at most (one page).
const READ_PAGE = 1000;
// Pages a full read of one status walks at most: past it the read is cut
// (`truncated`), and a lookup by name refuses rather than answer "not found".
const READ_MAX_PAGES = 20;

// --- Pending invites ---

// The longest an invite may stay pending: an expiry asked by a peer core is
// clamped to it.
const MAX_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60;
// The lifetime of an invite recorded without an expiry (an earlier release,
// or a peer core that sends none): no invite ever lived longer.
const LEGACY_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60;
// Expired invites one write deletes at most (oldest first).
const EXPIRED_SWEEP_MAX = 200;
// The purpose of an invite sent on the owner's behalf for an account
// transfer: its lifecycle belongs to the transfer flow.
const PURPOSE_ACCOUNT_TRANSFER = 'account-transfer';
// Pending invites an account may hold as a delegate, when the host gives no
// limit (the host reads `delegation.maxPendingInvitesReceived`).
const DEFAULT_MAX_PENDING_INVITES_RECEIVED = 50;
// Pending requests an account may have sent, when the host gives no limit
// (the host reads `delegation.maxPendingInvitesSent`).
const DEFAULT_MAX_PENDING_INVITES_SENT = 20;
// Accounts one account may create through `createAccount` per day, by
// default (the host reads `delegation.accountCreation.maxPerDay`).
const DEFAULT_ACCOUNT_CREATION_MAX_PER_DAY = 20;

// --- Undo of a created account ---

// How long after its creation (the anchor's `activatedAt`, the controlled
// account's core clock) the delegate may still have an untouched account it
// created removed (`delegations.undoCreation`): the answer of the creation,
// two failed writes of the delegate's record and the retried undo calls, with
// margin.
const UNDO_CREATION_WINDOW_SECONDS = 600;

// --- Verification of the delegate account ---

// How long after a relationship turned active a missing (or not yet active)
// record on the delegate's side is not read as "gone": an accept or an
// account creation writes the controlled account's record before the
// delegate's one.
const DELEGATE_VERIFY_GRACE_SECONDS = 600;
// How long a verification of a relationship is trusted by the lists: a
// relationship checked less than this ago is not checked again when listed.
const RELATIONSHIP_RECHECK_SECONDS = 24 * 60 * 60;
// Relationships one list call checks at most (oldest check first), after its
// answer is sent.
const RELATIONSHIP_CHECKS_PER_LIST = 10;

export {
  // namespaces (reserved roots)
  NS,
  NS_INTERNAL,
  RESERVED_PARENT_STREAM_IDS,

  // stream-id builders
  delegatesStreamId,
  controlledStreamId,

  // classification predicates
  canonicalLocalStreamId,
  isDelegationStreamId,
  isDelegationInternalStreamId,

  // hidden region
  HIDDEN_REGION,

  // event types
  ET_PREFIX,
  ET_ANCHOR,
  ET_MIRROR,
  ALL_EVENT_TYPES,
  isDelegationEventType,

  // clientData discriminators + statuses
  CLIENTDATA_KIND,
  STATUS,
  ORIGIN,

  // delegate token app ids
  DELEGATE_APP_ID_PREFIX,
  isReservedAppId,

  // server-side writes
  SYSTEM_ACCESS_ID,

  // reads
  READ_PAGE,
  READ_MAX_PAGES,

  // pending invites
  MAX_INVITE_TTL_SECONDS,
  LEGACY_INVITE_TTL_SECONDS,
  EXPIRED_SWEEP_MAX,
  PURPOSE_ACCOUNT_TRANSFER,
  DEFAULT_MAX_PENDING_INVITES_RECEIVED,
  DEFAULT_MAX_PENDING_INVITES_SENT,
  DEFAULT_ACCOUNT_CREATION_MAX_PER_DAY,

  // undo of a created account
  UNDO_CREATION_WINDOW_SECONDS,

  // verification of the delegate account
  DELEGATE_VERIFY_GRACE_SECONDS,
  RELATIONSHIP_RECHECK_SECONDS,
  RELATIONSHIP_CHECKS_PER_LIST,
};
