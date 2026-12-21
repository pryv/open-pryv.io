/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Shared structural types for the CMC plugin modules.

import type { LogFn } from '@pryv/boiler';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
// All methods optional: callers use `logger?.warn?.(...)` style throughout.
type CmcLogger = { debug?: LogFn; warn?: LogFn; info?: LogFn; error?: LogFn };

// Outbound HTTP dependency bag (dependency-injected fetch), consumed by
// outbound.postToPeer and threaded through every handler. One declaration —
// previously copied in 7 modules.
type FetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

type FetchLike = (url: string, init?: FetchInit) => Promise<{
  status: number;
  ok?: boolean;
  // Absent on unit fakes; a real fetch always has it (read for Retry-After).
  headers?: { get: (name: string) => string | null };
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

type OutboundDeps = {
  fetch: FetchLike;
  timeoutMs?: number;
  logger?: CmcLogger;
  // The counterparty identity check (see VerifyCounterparty below). Absent,
  // every identity is refused (`cmc-counterparty-unverified`, `no-verifier`).
  verifyCounterparty?: VerifyCounterparty;
  // Which counterparty platforms may be exchanged with (`cmc.allowedPeerHosts`,
  // peerHostGate.ts). Always carried by the consent deps; absent on the deps of
  // calls that are not consent exchanges (delegation, OAuth notices).
  peerPolicy?: PeerHostPolicy;
};

// ───────────────────── Mall views (DI seams) ─────────────────────
// CMC handlers receive `mall` via dependency injection and are unit-tested
// with simple fakes, so they model narrow promise-based views instead of
// importing the full Mall interface. One shared declaration per group —
// previously re-declared per module with diverging shapes.
// (retryQueue keeps a local specialization: its events flow as RetryEvent.)

/** Counterparty reference as stored in clientData (unverified payload —
 *  all fields optional; the RESOLVED form with required username/host stays
 *  a local type in the modules that produce it). */
export type CounterpartyRef = {
  username?: string;
  host?: string;
  apiEndpoint?: string;
  remoteChatStreamId?: string;
  remoteCollectorStreamId?: string;
  // Server-stamped: the endpoint (`protocol//host/path`, no token) the
  // counterparty's identity was verified on (counterpartyIdentity.ts).
  verifiedEndpoint?: string;
};

/** The verdict on a counterparty's claimed identity (counterpartyIdentity.ts). */
export type CounterpartyVerdict =
  | { ok: true; identity: { username: string; host: string }; endpointIdentity: string; via: string }
  | { ok: false; reason: 'unverified' | 'unavailable'; cause: string; detail?: Record<string, unknown> };

/**
 * Injected by the api-server (business/src/outbound/peerIdentity.ts): accepts
 * `claimed` only on the endpoint its host's platform gives that user.
 */
export type VerifyCounterparty = (params: {
  claimed: { username?: unknown; host?: unknown };
  endpoint: string;
  hostCandidates?: string[];
}) => Promise<CounterpartyVerdict>;

/** The `clientData.cmc` bag CMC stamps on accesses — union of all fields
 *  the handlers read/write (role decides which subset is present). */
export type CmcClientData = {
  role?: string;
  appCode?: string;
  counterparty?: CounterpartyRef;
  peerAccessId?: string;
  features?: { chat?: boolean; systemMessaging?: boolean; reach?: boolean; [k: string]: unknown };
  backChannelApiEndpoint?: string;
  capability?: { mode?: string; [k: string]: unknown };
  kind?: string;
  capabilityId?: string | null;
  requestEventId?: string | null;
  singleUse?: boolean;
  // Stamped on data-grant accesses at build time (acceptOrchestration.
  // buildDataGrantPayload); acceptEventId keys the idempotent reuse on
  // accept re-dispatch. `offerEventId` is also stamped on the requester's
  // back-channel access (handleIncomingAccept) so a revoke forwarded from
  // that side carries it too.
  offerEventId?: string | null;
  acceptEventId?: string | null;
  // The requester's original `consent/request-cmc` trigger event id — the
  // invite the whole relationship descends from. Distinct from
  // `requestEventId`, which is the same value but lives on the CAPABILITY
  // access; this is its copy on a relationship access, so a revoke can carry
  // it without a capability lookup. Absent on relationships minted before the
  // stamp existed, and on the accepter side it is an opaque correlation id.
  inviteEventId?: string | null;
  // The relationship's per-request scope stream (e.g.
  // `:_cmc:apps:my-app:study-a`). Both sides anchor their chat / collector
  // streams under it, so it is the one identifier that names a single
  // relationship on both accounts — unlike appCode, which is the app scope
  // and is therefore shared by every relationship of that app. See
  // relationshipKey.ts.
  scopeStreamId?: string | null;
  // Requester side (the back-channel): the peer's accept trigger this
  // relationship is paired with, and when that accept was received here (the
  // accept event's `created`, this core's clock): an older accept arriving
  // later (a retry) does not re-pair the relationship.
  peerAcceptEventId?: string | null;
  peerAcceptReceivedAt?: number | null;
};

/** Access as seen through the CMC mall view (mallAccessesAdapter output). */
export type CmcAccessLike = {
  id: string;
  // The version of an updated access; the stored `id` is always the base id.
  serial?: number | null;
  type?: string;
  name?: string;
  token?: string;
  apiEndpoint?: string;
  permissions?: Array<Record<string, unknown>>;
  clientData?: { cmc?: CmcClientData; [k: string]: unknown };
  // Server-only: the token-bearing URLs at which this core calls the other
  // account (see peerEndpoints.ts). Never returned by the API.
  peerEndpoints?: { counterparty?: string; backChannel?: string } | null;
  created?: number;
  createdBy?: string;
  modified?: number;
  modifiedBy?: string;
  expires?: number | null;
};

export type MallParams = Record<string, unknown>;

// Contract: `update` and `delete` implementations MUST invalidate any
// token-auth access-logic cache for the affected access (the adapter used in
// production does this via an injected cache-bust). The CMC handlers rely on
// that and never bust caches themselves, so a wiring site that hands the
// handlers a mall whose accesses does NOT invalidate the cache (e.g. the raw
// Mall, which has no `accesses` at all) leaves stale token-auth reads.
export type MallAccessesLike = {
  create: (userId: string, params: MallParams) => Promise<CmcAccessLike>;
  get: (userId: string, params?: MallParams) => Promise<CmcAccessLike[]>;
  // Read by id. Optional so unit fakes may omit it; callers then scan `get`.
  getOne?: (userId: string, params: { id: string }) => Promise<CmcAccessLike | null>;
  update: (userId: string, params: MallParams) => Promise<CmcAccessLike | null | undefined>;
  delete: (userId: string, params: MallParams) => Promise<unknown>;
};

// `update`'s 3rd/4th arguments and `updateWithMerge`'s 4th/5th mirror the
// real Mall's (transaction, { onlyIfNotTrashed, skipVersioning }). Optional
// so unit fakes may take the short form; the dispatch loop passes
// `skipVersioning` on every trigger-status stamp (see STATUS_STAMP_OPTS in
// dispatch.ts). The transaction slot is typed `null` rather than the Mall's
// own transaction type because no CMC caller opens one: it exists only so
// the options argument lands in the right position.
// `updateWithMerge` is the read-merge-write of one event: `merge` receives
// the event as stored at write time and returns the full event to write, or
// null to write nothing (a missing event throws).
export type MallEventUpdateOpts = { onlyIfNotTrashed?: boolean; skipVersioning?: boolean };

/** An event as `updateWithMerge` hands it to the merge and takes it back. */
export type MallStoredEventLike = { id: string; type?: string; streamIds?: string[]; content?: unknown; modified?: number };

export type MallEventsLike = {
  create: (userId: string, params: MallParams) => Promise<{ id?: string; [k: string]: unknown }>;
  get: (userId: string, params: MallParams) => Promise<Array<Record<string, unknown>>>;
  getOne?: (userId: string, eventId: string) => Promise<Record<string, unknown> | null>;
  update: (userId: string, params: MallParams, transaction?: null, opts?: MallEventUpdateOpts) => Promise<unknown>;
  updateWithMerge: (userId: string, eventId: string, merge: (stored: MallStoredEventLike) => MallStoredEventLike | null, transaction?: null, opts?: MallEventUpdateOpts) => Promise<MallStoredEventLike | null>;
  // The real mall's delete takes the stored event. Optional so unit fakes
  // may omit it (the ledger then skips pruning).
  delete?: (userId: string, event: MallStoredEventLike) => Promise<unknown>;
};

export type MallStreamsLike = {
  create: (userId: string, params: MallParams & { id: string }) => Promise<unknown>;
  getOne?: (userId: string, params?: MallParams) => Promise<unknown>;
  // The real mall's single-stream read (MallUserStreams). Used as the
  // cheap "do the reserved parents already exist?" probe on read paths,
  // where the lazy-provisioning hook now also runs. Optional so unit
  // fakes may omit it (callers then fall back to an idempotent create).
  getOneWithNoChildren?: (userId: string, streamId: string, storeId?: string | null) => Promise<unknown>;
  // Partial update (MallUserStreams.update). Optional so unit fakes may omit it.
  update?: (userId: string, params: MallParams & { id: string }) => Promise<unknown>;
  // Takes the stream id itself, like the real mall (MallUserStreams.delete),
  // not a params object: the mall parses the id to route it to its store.
  delete?: (userId: string, streamId: string) => Promise<unknown>;
};

/** Full view — modules needing fewer groups compose their own deps type
 *  from the groups above. */
export type MallLike = {
  accesses: MallAccessesLike;
  events: MallEventsLike;
  streams: MallStreamsLike;
};

/** What the retry loop knows of the previous attempt of the trigger it
 * re-dispatches (retryQueue.processRetryEvent). Absent on a live dispatch.
 * `lastFailureDetail` is the handler's own failure detail, stored as is. */
export type RetryContext = {
  attempts: number;
  lastFailureReason: string | null;
  lastFailureDetail: unknown;
};

export type { LogFn, CmcLogger, FetchInit, FetchLike, OutboundDeps };
