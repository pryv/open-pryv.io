/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, RetryContext } from './_types.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: outbound retry queue.
 *
 * Zero new storage primitive: retry "queue" is just events in a hidden
 * companion stream `:_cmc:_internal:retries` (one event per pending
 * retry). The event content carries (see RetryContent for the rest:
 * originalCreatedBy, delivery, settledReason):
 *
 *   - originalEventId      : the trigger event we're re-attempting
 *   - originalType         : the CMC event type (e.g. consent/accept-cmc)
 *   - originalStreamIds    : original streamIds (for re-dispatch context)
 *   - originalContent      : original trigger content (so dispatch can
 *                            re-run with the same payload even if the
 *                            trigger event has been GC'd)
 *   - attempts             : the number of the record's next loop attempt
 *                            (1 at enqueue); on a failed-permanent record,
 *                            the loop attempts made
 *   - lastFailureReason    : reason string from last attempt
 *   - lastFailureDetail    : detail object (optional)
 *   - nextAttemptAfter     : ms-epoch; loop skips events with future timestamps
 *   - status               : 'pending' | 'succeeded' | 'failed-permanent'
 *
 * Backoff schedule (ms): 1_000, 5_000, 25_000, 125_000, then 600_000
 * (capped at MAX_DELAY_MS = 10 minutes). After MAX_ATTEMPTS = 6 loop
 * attempts the event is marked 'failed-permanent' and stops getting picked
 * up; it is pruned after FAILED_RETENTION_MS (below). When the peer answered
 * 408 or 429, or 503, with a Retry-After, the next attempt is no earlier than
 * it says (capped: RETRY_AFTER_MAX_MS, DELIVERY_RETRY_AFTER_MAX_MS).
 *
 * A second kind of record, the DELIVERY (`content.delivery`), queues one
 * outbound request rather than a trigger: a `consent/revoke-cmc` notice
 * whose counterparty could not be reached, or the back-channel info an
 * incoming accept sends back (consent/back-channel-cmc). The trigger it came
 * from is already complete (for a revoke, the local teardown is
 * authoritative and the access that held the peer endpoint is gone), so the
 * record carries the endpoint and the body itself; it is re-sent as is, on
 * its own, longer schedule
 * (DELIVERY_BACKOFF_BASE_MS × 5^n capped at DELIVERY_MAX_DELAY_MS: 1 min,
 * 5 min, 25 min, about 2 h, then 6 h; DELIVERY_MAX_ATTEMPTS = 8 re-sends
 * from the loop after the in-request round, about 27 h in all) and marked
 * 'failed-permanent' past it, the endpoint's credential removed on either
 * terminal state.
 *
 * A record older than its whole schedule plus a margin (STALE_AFTER_MS,
 * DELIVERY_STALE_AFTER_MS, from the record's `time`) is retired as
 * 'failed-permanent' with reason 'cmc-retry-stale' and never dispatched:
 * a loop that starts on a core which ran with it off must not replay the
 * backlog that built up meanwhile (accepts, chats, scope updates the
 * users saw fail months ago).
 *
 * Terminal records are pruned by the loop: a succeeded one on the next
 * pass, a failed-permanent one after FAILED_RETENTION_MS. The loop reads
 * the stream in pages (up to MAX_PAGES), so a pending record is not hidden
 * behind newer ones.
 *
 * The loop is run on an interval by one designated API worker; the
 * scheduling is wired separately (bootRetryLoop.ts). This module runs no
 * timer of its own: it depends on the mall, an injected dispatch, the
 * `fetch` in the dispatch deps (deliveries) and the configured seal.
 *
 * Credentials at rest. A pending record holds credentials: a delivery's
 * peer endpoint (its token), this account's own back-channel endpoint in a
 * back-channel body, an accept's capability URL. Every string of a pending
 * record's content that carries a URL user part is stored sealed
 * (`sealed:<kid>.<envelope>`, bound to `cmc-retry:<userId>:<eventId>`), with
 * the seal the host configures once at start (configureCredentialSeal);
 * without it nothing is queued. One writer (writeRecord) seals a pending
 * record and scrubs a terminal one (no credential URL left, whichever kind);
 * one reader (openRecord) opens a record before it is processed. A record
 * whose stored credential does not open (the key changed, a rollback and
 * back, a record moved to another account) is retired unsent as
 * 'failed-permanent', reason 'cmc-retry-credential-unreadable'. A record
 * written in clear by an earlier release is processed as it is and sealed
 * at its next write.
 */

const C = require('./constants.ts');
const { isRetryableFailure, isPeerAccessGone, postToPeer, stripCredentials, retryAfterOf } = require('./outbound.ts');
const credentialStrings: typeof import('storages/interfaces/_shared/credentialStrings.ts') = require('storages/interfaces/_shared/credentialStrings.ts');
const credentialUrls: typeof import('business/src/accesses/credentialUrls.ts') = require('business/src/accesses/credentialUrls.ts');
const { sealStrings, openStrings, hasSealedString, hasClearCredential } = credentialStrings;
const { withoutCredentialUrls } = credentialUrls;
const { CAPABILITY_REFUSAL_IDS, CmcErrorIds } = require('./errorIds.ts');
const { findDataGrantByAcceptEventId, hasBackChannel } = require('./handleAccept.ts');
const { isAccountGoneError } = require('./accountWriteGuard.ts');

const MAX_ATTEMPTS = 6;
const MAX_DELAY_MS = 10 * 60 * 1000; // 10 min
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MULTIPLIER = 5;
const DELIVERY_MAX_ATTEMPTS = 8;
const DELIVERY_MAX_DELAY_MS = 6 * 60 * 60 * 1000; // 6 h
const DELIVERY_BACKOFF_BASE_MS = 60_000;
// The trigger schedule spans about 23 min, the delivery one about 27 h; with
// Retry-After hints at their caps (below), up to about 1 h and 28 h.
const STALE_AFTER_MS = 2 * 60 * 60 * 1000; // 2 h
const DELIVERY_STALE_AFTER_MS = 30 * 60 * 60 * 1000; // 30 h
const FAILED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 d
// The longest wait a peer's Retry-After (408 / 429 / 503) may impose on one
// attempt. A trigger record keeps its own cap (MAX_DELAY_MS), so its six
// attempts stay well inside STALE_AFTER_MS; a delivery record waits at most
// 30 min on the attempts whose normal delay is shorter, so its eight attempts
// stay inside DELIVERY_STALE_AFTER_MS. A hint never shortens the normal delay.
const RETRY_AFTER_MAX_MS = MAX_DELAY_MS;
const DELIVERY_RETRY_AFTER_MAX_MS = 30 * 60 * 1000; // 30 min
const STALE_REASON = 'cmc-retry-stale';
// A revoke notice of a deleted account whose stored endpoint does not open
// (the storage returns it empty): retired unsent, never retried.
const NOTICE_CREDENTIAL_UNREADABLE_REASON = 'cmc-notice-credential-unreadable';
// A retried `consent/accept-cmc` whose author is the server (`createdBy`
// `system`, or a record on `:_cmc:inbox`, where the only accept is the
// server's mirror of a received one): never re-dispatched. Every accept a
// client writes carries its access id; the server's own copies are not
// triggers, and re-running one would mint again (the mirror: the peer's
// back-channel access; an apps-stream copy: the owner's data grant, since a
// system author reads as the owner's accept). No path enqueues such a record
// today; this is the defence should one appear (an operator tool, a crafted
// record).
const SYSTEM_AUTHORED_REASON = 'cmc-retry-system-authored';
// A record in the retries stream that the plugin did not write. The plugin
// enqueues through the mall with no `createdBy` (stamped `system`), the exact
// `:_cmc:_internal:retries` stream and the `cmc-internal/retry-cmc` type; a
// record failing any of those was placed by something else (a crafted write, a
// legacy stream parented inside the queue) and is never dispatched.
const FOREIGN_RECORD_REASON = 'cmc-retry-foreign-record';
// A pending record whose stored credential does not open: retired unsent.
const CREDENTIAL_UNREADABLE_REASON = 'cmc-retry-credential-unreadable';
const PAGE_SIZE = 200;
const MAX_PAGES = 50;
// Every write of the plugin on a retry record skips event versioning: the
// record holds a peer token (a delivery's endpoint, an accept's capability
// URL) that must not be copied into history rows.
const WRITE_OPTS = { skipVersioning: true };

type EventLike = {
  id?: string;
  streamIds?: string[];
  type: string;
  content: Record<string, unknown>;
  time?: number;
  createdBy?: string;
};

type RetryEvent = EventLike & { content: RetryContent };
type RetryContent = {
  originalEventId?: string | null;
  originalType?: string;
  originalStreamIds?: string[];
  originalContent?: Record<string, unknown> | null;
  // The access that wrote the trigger. A retry has no request context, so a
  // handler that must know who wrote the trigger (the accept, to find the
  // delegation an accept was given through) reads it back from here.
  originalCreatedBy?: string | null;
  attempts?: number;
  lastFailureReason?: string;
  lastFailureDetail?: unknown;
  nextAttemptAfter?: number;
  status: 'pending' | 'succeeded' | 'failed-permanent';
  // Set on a revoke delivery record marked succeeded without being taken:
  // the peer had already deleted the access it is sent through. Or on a
  // trigger record written before its trigger's live handling, which reached
  // a verdict (`handled-live`, see settleRecord).
  settledReason?: 'peer-access-gone' | 'handled-live';
  // A delivery record: the one request to re-send. `apiEndpoint` carries
  // the peer token while the record is pending (stored sealed, and this
  // stream is unreadable by any API path); it is replaced by the
  // credential-free URL once the record is terminal.
  delivery?: { apiEndpoint: string; path: string; body: unknown } | null;
};

type MallParams = Record<string, unknown>;
type MallLike = {
  events: {
    create: (userId: string, params: MallParams) => Promise<EventLike>;
    update: (userId: string, params: MallParams, transaction?: null, opts?: { skipVersioning?: boolean }) => Promise<unknown>;
    get: (userId: string, params?: MallParams) => Promise<RetryEvent[]>;
    // The real mall's delete takes the stored event; optional so unit fakes
    // may omit it (terminal records are then kept).
    delete?: (userId: string, event: EventLike) => Promise<unknown>;
    getOne?: (userId: string, eventId: string) => Promise<EventLike | null>;
  };
  // Used to delete the data grant of an accept that failed for good; optional
  // so unit fakes may omit it (the grant is then kept).
  accesses?: {
    get?: (userId: string, params: MallParams) => Promise<unknown>;
    delete?: (userId: string, params: { id: string }) => Promise<unknown>;
  };
};
type DeliveryDeps = {
  fetch: (url: string, init?: Record<string, unknown>) => Promise<Response>;
  timeoutMs?: number;
  logger?: CmcLogger;
  // Which platforms may be called (business/src/outbound/peerAllowList.ts,
  // enforced by outbound.requestPeer); a revocation always is.
  peerPolicy?: PeerHostPolicy;
};

type DispatchFn = (params: {
  userId: string;
  event: EventLike;
  deps: unknown;
}) => Promise<{
  handled: boolean;
  status: string;
  reason?: string;
  detail?: { peerReason?: string } | null;
}>;

type RetryDeps = {
  mall: MallLike;
  dispatch: DispatchFn;
  dispatchDeps: unknown;          // forwarded into dispatch
  now?: () => number;
  logger?: CmcLogger;
};
// What a send of a queued delivery reads (the fetch is in dispatchDeps).
type DeliveryAttemptDeps = Pick<RetryDeps, 'dispatchDeps' | 'now' | 'logger'>;

// -- Credentials at rest ------------------------------------------------------

/** Seals and opens one string under a context; `open` throws when it does not open. */
type CredentialSeal = {
  seal: (context: string, value: string) => string;
  open: (context: string, stored: string) => string;
};

let credentialSeal: CredentialSeal | null = null;
const MAX_UNREADABLE_PATHS = 20;
const MAX_UNREADABLE_PATH_LENGTH = 200;

/**
 * Set by the host once, at start (the core's token protection: its
 * `sealSecret` / `openSecret`); `null` unsets it. Without it, enqueueing
 * throws (every caller logs that the record could not be written and goes
 * on without it) and a sealed record cannot be opened.
 */
function configureCredentialSeal (seal: CredentialSeal | null): void {
  credentialSeal = seal;
}

/** The envelope context of a record: bound to the account and the event. */
function recordContext (userId: string, eventId: string): string {
  return 'cmc-retry:' + userId + ':' + eventId;
}

/** The stored form of a pending record's content: every credential string sealed. */
function sealedContent (userId: string, eventId: string | undefined, content: RetryContent): RetryContent {
  const s = credentialSeal;
  if (s == null) throw new Error('cmc/retry: no credential seal is configured, the record is not written');
  if (typeof eventId !== 'string' || eventId.length === 0) throw new Error('cmc/retry: a record without id cannot be sealed');
  const context = recordContext(userId, eventId);
  return sealStrings(content, (clear) => s.seal(context, clear)) as RetryContent;
}

/**
 * The stored form of a terminal record's content: no credential left. A
 * delivery keeps its host (terminalDelivery), and the user part of every URL
 * anywhere else in the record (a trigger's capability URL) is removed.
 */
function terminalContent (c: RetryContent): RetryContent {
  return withoutCredentialUrls({ ...c, delivery: terminalDelivery(c) }) as RetryContent;
}

/**
 * The one write of a record the plugin makes after its creation: a pending
 * record is stored sealed, a terminal one scrubbed. `event` is the record as
 * read (its content opened); `content` the new content in clear.
 */
async function writeRecord (userId: string, event: RetryEvent, content: RetryContent, deps: RetryDeps): Promise<void> {
  const stored = content.status === 'pending' ? sealedContent(userId, event.id, content) : terminalContent(content);
  await deps.mall.events.update(userId, {
    ...event,
    ...serverModification(deps),
    content: stored,
  }, null, WRITE_OPTS);
}

/**
 * The one read: a record with its content opened. A record without sealed
 * value (written by an earlier release) comes back as it is. `unreadable`
 * lists the paths whose value did not open (they read `null`).
 */
function openRecord (userId: string, event: RetryEvent): { record: RetryEvent; unreadable: string[] } {
  if (!hasSealedString(event?.content)) return { record: event, unreadable: [] };
  const s = credentialSeal;
  const context = recordContext(userId, String(event.id));
  const { value, unreadable } = openStrings(event.content, (stored) => {
    if (s == null) throw new Error('no credential seal is configured');
    return s.open(context, stored);
  });
  // The paths name client-chosen keys too: bounded before they reach a record or a log line.
  const listed = unreadable.slice(0, MAX_UNREADABLE_PATHS).map((p) => p.slice(0, MAX_UNREADABLE_PATH_LENGTH));
  return { record: { ...event, content: value as RetryContent }, unreadable: listed };
}

/**
 * Compute the next-attempt-after timestamp given attempts count.
 *
 * attempts is 1-based: the FIRST retry (attempts=1) waits BACKOFF_BASE_MS;
 * the second waits BASE * MULTIPLIER, capped at MAX_DELAY_MS.
 */
function nextAttemptAt (params: { attempts: number; now: number }): number {
  const { attempts, now } = params;
  // For attempts=1 → base, attempts=2 → base*5, attempts=3 → base*25, ...
  const delay = Math.min(
    BACKOFF_BASE_MS * Math.pow(BACKOFF_MULTIPLIER, Math.max(0, attempts - 1)),
    MAX_DELAY_MS
  );
  return now + delay;
}

/**
 * The peer's Retry-After carried by a failure detail (`retryAfterMs`, set by
 * the handlers from an outbound 408 / 429 / 503), or null.
 */
function retryAfterHintOf (detail: unknown): number | null {
  if (detail == null || typeof detail !== 'object') return null;
  const ms = (detail as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * The next attempt with a peer's Retry-After honoured: never earlier than the
 * normal schedule (`scheduled`), never earlier than the hint, and the hint
 * itself capped at `capMs`.
 */
function honourRetryAfter (params: { scheduled: number; now: number; retryAfterMs: number | null; capMs: number }): number {
  const { scheduled, now, retryAfterMs, capMs } = params;
  if (retryAfterMs == null) return scheduled;
  return Math.max(scheduled, now + Math.min(retryAfterMs, capMs));
}

/**
 * Enqueue a retry event after a handler returned a retryable failure.
 *
 * If the failure was non-retryable (4xx-style) we skip enqueueing and
 * return null. The caller can then mark the trigger as 'failed' directly.
 *
 * Returns the created retry event (or null when skipped).
 */
async function enqueueRetry (params: {
  userId: string;
  trigger: EventLike;
  failureReason: string;
  failureDetail?: { peerReason?: string } | null;
  // The first attempt no earlier than this long from now (a record written
  // before its trigger is handled, see dispatch: the loop must not run the
  // trigger beside its live handling).
  notBeforeMs?: number;
  deps: RetryDeps;
}): Promise<EventLike | null> {
  const { userId, trigger, failureReason, failureDetail, deps } = params;

  // Non-retryable: skip.
  if (!isRetryableReason(failureReason, failureDetail)) {
    return null;
  }

  const now = (deps.now ?? Date.now)();
  const scheduled = honourRetryAfter({
    scheduled: nextAttemptAt({ attempts: 1, now }), now, retryAfterMs: retryAfterHintOf(failureDetail), capMs: RETRY_AFTER_MAX_MS,
  });
  const notBeforeMs = typeof params.notBeforeMs === 'number' && Number.isFinite(params.notBeforeMs) && params.notBeforeMs > 0 ? params.notBeforeMs : 0;
  const content: RetryContent = {
    originalEventId: trigger.id ?? null,
    originalType: trigger.type,
    originalStreamIds: trigger.streamIds ?? [],
    originalContent: trigger.content ?? null,
    originalCreatedBy: typeof trigger.createdBy === 'string' ? trigger.createdBy : null,
    attempts: 1,
    lastFailureReason: failureReason,
    lastFailureDetail: failureDetail ?? null,
    nextAttemptAfter: Math.max(scheduled, now + notBeforeMs),
    status: 'pending',
  };

  const event = await createRecord(userId, content, now, deps.mall);
  deps.logger?.debug?.('cmc/retry: enqueued', {
    userId,
    retryEventId: event?.id,
    originalType: trigger.type,
    nextAttemptAfter: content.nextAttemptAfter,
  });
  return event;
}

/**
 * Settle a trigger record whose trigger was handled live after all (the record
 * written before its handling, see dispatch): `succeeded`, `settledReason`
 * `handled-live`, its credentials scrubbed like any terminal record. The loop
 * prunes it on its next pass. `record` is the record as enqueueRetry returned
 * it.
 */
async function settleRecord (params: { userId: string; record: EventLike; deps: Pick<RetryDeps, 'mall' | 'now'> }): Promise<void> {
  const { userId, record, deps } = params;
  const c = record.content as RetryContent;
  await writeRecord(userId, record as RetryEvent, { ...c, status: 'succeeded', settledReason: 'handled-live' }, deps as RetryDeps);
}

/**
 * Re-arm a trigger record written before its trigger was handled, once the
 * live handling failed retryably: one record per trigger, carrying the real
 * reason and detail, first due on the normal schedule (attempt 1, the peer's
 * Retry-After honoured), as enqueueRetry would have written it.
 */
async function rearmRecord (params: {
  userId: string;
  record: EventLike;
  failureReason: string;
  failureDetail?: unknown;
  deps: Pick<RetryDeps, 'mall' | 'now'>;
}): Promise<void> {
  const { userId, record, failureReason, failureDetail, deps } = params;
  const now = (deps.now ?? Date.now)();
  const c = record.content as RetryContent;
  await writeRecord(userId, record as RetryEvent, {
    ...c,
    status: 'pending',
    attempts: 1,
    lastFailureReason: failureReason,
    lastFailureDetail: failureDetail ?? null,
    nextAttemptAfter: honourRetryAfter({
      scheduled: nextAttemptAt({ attempts: 1, now }), now, retryAfterMs: retryAfterHintOf(failureDetail), capMs: RETRY_AFTER_MAX_MS,
    }),
  }, deps as RetryDeps);
}

/**
 * Create a record, its content sealed under an id minted first (the
 * envelope context names it). Throws, writing nothing, when no seal is
 * configured. Returns the record with its content in clear.
 */
async function createRecord (userId: string, content: RetryContent, now: number, mall: MallLike): Promise<EventLike> {
  const { createId } = require('@paralleldrive/cuid2');
  const id: string = createId();
  const stored = sealedContent(userId, id, content);
  const event = await mall.events.create(userId, {
    id,
    streamIds: [C.NS_INTERNAL_RETRIES],
    type: C.ET_RETRY,
    time: now / 1000,
    content: stored,
  });
  // The envelopes name this id: a store that kept another one would make
  // every record unreadable at its first read.
  if (event?.id !== id) throw new Error('cmc/retry: the store did not keep the minted record id');
  return { ...event, content };
}

let deliveryBackoffBaseMs = DELIVERY_BACKOFF_BASE_MS;

/** The next attempt of a delivery record (minutes, then hours). */
function nextDeliveryAttemptAt (params: { attempts: number; now: number }): number {
  const { attempts, now } = params;
  const delay = Math.min(
    deliveryBackoffBaseMs * Math.pow(BACKOFF_MULTIPLIER, Math.max(0, attempts - 1)),
    DELIVERY_MAX_DELAY_MS
  );
  return now + delay;
}

/**
 * Tests that run real cores (child processes): a shorter first delay, so a
 * queued delivery is due within the test. `null` restores the default.
 */
function setDeliveryBackoffBaseMsForTests (ms: number | null): void {
  deliveryBackoffBaseMs = ms ?? DELIVERY_BACKOFF_BASE_MS;
}

/**
 * Queue one outbound request whose first attempts failed retryably (the
 * peer down, a 5xx, a timeout): a revoke notice, or an incoming accept's
 * back-channel info. `originalEventId` and
 * `originalType` name the trigger it came from, for the operator; the
 * request itself (`delivery`) is what the loop re-sends. Returns the record.
 */
async function enqueueDelivery (params: {
  userId: string;
  delivery: { apiEndpoint: string; path: string; body: unknown };
  originalEventId?: string | null;
  originalType: string;
  failureReason: string;
  failureDetail?: unknown;
  deps: { mall: MallLike; now?: () => number; logger?: CmcLogger };
}): Promise<EventLike> {
  const { userId, delivery, deps } = params;
  const now = (deps.now ?? Date.now)();
  const content: RetryContent = {
    originalEventId: params.originalEventId ?? null,
    originalType: params.originalType,
    originalStreamIds: [],
    originalContent: null,
    originalCreatedBy: null,
    delivery,
    attempts: 1,
    lastFailureReason: params.failureReason,
    lastFailureDetail: params.failureDetail ?? null,
    nextAttemptAfter: honourRetryAfter({
      scheduled: nextDeliveryAttemptAt({ attempts: 1, now }), now, retryAfterMs: retryAfterHintOf(params.failureDetail), capMs: DELIVERY_RETRY_AFTER_MAX_MS,
    }),
    status: 'pending',
  };
  const event = await createRecord(userId, content, now, deps.mall);
  deps.logger?.info?.('cmc/retry: delivery queued', {
    userId,
    retryEventId: event?.id,
    originalType: params.originalType,
    host: stripCredentials(delivery.apiEndpoint),
    nextAttemptAfter: content.nextAttemptAfter,
  });
  return event;
}

/**
 * A terminal delivery record keeps the host, not the token. A back-channel
 * delivery also carries a credential in its body (this account's own
 * back-channel endpoint): dropped from the body too.
 */
function terminalDelivery (c: RetryContent): RetryContent['delivery'] {
  if (c.delivery == null) return c.delivery;
  // A value that did not open reads null (openRecord): kept null.
  const endpoint = c.delivery.apiEndpoint;
  const delivery = { ...c.delivery, apiEndpoint: typeof endpoint === 'string' ? stripCredentials(endpoint) : endpoint };
  if (c.originalType === C.ET_BACK_CHANNEL) {
    const body = c.delivery.body as { content?: Record<string, unknown> } | null | undefined;
    if (body?.content != null && typeof body.content === 'object') {
      const content: Record<string, unknown> = { ...body.content };
      delete content.apiEndpoint;
      delivery.body = { ...body, content };
    }
  }
  return delivery;
}

/** What one send of a queued delivery decided; the caller stores it. */
type DeliveryVerdict = {
  outcome: 'succeeded' | 'rescheduled' | 'failed-permanent';
  // Rescheduled: the number of the next attempt; failed-permanent: the
  // attempts made; succeeded: the attempts made, this one included.
  attempts: number;
  // The peer's answer: outbound reason ('http-4xx', 'network', 'refused', ...) and HTTP status.
  reason?: string;
  status?: number;
  // The error id of the peer's answer body, when it has one.
  errorId?: string;
  refused?: boolean;
  nextAttemptAfter?: number;
  detail?: { peerReason?: string; status?: number; kind?: string; retryAfterMs?: number };
};

/**
 * One send of a queued delivery (`attempts` made so far), and the verdict:
 * a 2xx settles it; a 4xx (the peer's considered answer) or a refused
 * destination retires it at once, except 408 / 429; anything else reschedules
 * it on the delivery schedule (no earlier than the peer's Retry-After, see
 * honourRetryAfter) until DELIVERY_MAX_ATTEMPTS. Stores nothing: an event
 * record (processDeliveryEvent) and a deletion-notice row apply it alike.
 */
async function attemptDelivery (params: {
  delivery: { apiEndpoint: string; path: string; body: unknown };
  attempts: number;
  now: number;
  // A queued revocation is sent to whatever host it goes to.
  purpose?: 'revocation';
  deps: DeliveryAttemptDeps;
  logContext?: Record<string, unknown>;
}): Promise<DeliveryVerdict> {
  const { delivery: d, attempts, now, deps } = params;
  const dd = (deps.dispatchDeps ?? {}) as Partial<DeliveryDeps>;
  const peerDeps: DeliveryDeps = { fetch: dd.fetch!, timeoutMs: dd.timeoutMs, logger: deps.logger ?? dd.logger, peerPolicy: dd.peerPolicy };
  let result: { ok: boolean; status?: number; reason?: string; kind?: string; retryAfterMs?: number; body?: unknown };
  try {
    result = await postToPeer({ apiEndpoint: d.apiEndpoint, path: d.path, body: d.body, purpose: params.purpose, deps: peerDeps });
  } catch (err: unknown) {
    result = { ok: false, reason: 'network' };
    deps.logger?.warn?.('cmc/retry: delivery threw', { ...params.logContext, error: String((err as Error)?.message || err) });
  }
  if (result.ok) return { outcome: 'succeeded', attempts };
  const nextAttempts = attempts + 1;
  const retryAfterMs = retryAfterOf(result) ?? null;
  const detail = retryAfterMs == null
    ? { peerReason: result.reason, status: result.status, ...(result.kind === 'peer-not-allowed' ? { kind: result.kind } : {}) }
    : { peerReason: result.reason, status: result.status, retryAfterMs };
  // A 4xx is the peer's answer (408 / 429 are 'http-retry-later', retried);
  // a refused destination can never be called.
  const refused = result.reason === 'refused';
  if (nextAttempts > DELIVERY_MAX_ATTEMPTS || result.reason === 'http-4xx' || refused) {
    const errorId = (result.body as { error?: { id?: unknown } } | null | undefined)?.error?.id;
    return {
      outcome: 'failed-permanent',
      attempts: nextAttempts - 1,
      reason: result.reason,
      status: result.status,
      ...(typeof errorId === 'string' ? { errorId } : {}),
      refused,
      detail,
    };
  }
  return {
    outcome: 'rescheduled',
    attempts: nextAttempts,
    reason: result.reason,
    status: result.status,
    detail,
    nextAttemptAfter: honourRetryAfter({
      scheduled: nextDeliveryAttemptAt({ attempts: nextAttempts, now }), now, retryAfterMs, capMs: DELIVERY_RETRY_AFTER_MAX_MS,
    }),
  };
}

/**
 * One attempt of a delivery record: the request re-sent as stored, the
 * verdict of attemptDelivery written back onto the record.
 */
async function processDeliveryEvent (params: {
  userId: string;
  retryEvent: RetryEvent;
  deps: RetryDeps;
  now: number;
}): Promise<{ outcome: 'succeeded' | 'rescheduled' | 'failed-permanent'; retryEventId?: string; attempts?: number }> {
  const { userId, retryEvent, deps, now } = params;
  const c = retryEvent.content;
  // A delivery to a platform the operator's list excludes is retired by the
  // attempt (refused), unless it ends a relationship.
  const purpose = c.originalType === C.ET_REVOKE || c.originalType === C.ET_MEMBER_REVOKE ? 'revocation' as const : undefined;
  const v = await attemptDelivery({ delivery: c.delivery!, attempts: c.attempts ?? 1, now, purpose, deps, logContext: { retryEventId: retryEvent.id } });
  if (v.outcome === 'succeeded') {
    await writeRecord(userId, retryEvent, { ...c, status: 'succeeded' }, deps);
    deps.logger?.info?.('cmc/retry: delivery succeeded', { retryEventId: retryEvent.id, attempts: v.attempts });
    return { outcome: 'succeeded', retryEventId: retryEvent.id };
  }
  if (v.outcome === 'failed-permanent' && c.originalType === C.ET_REVOKE && isPeerAccessGone(v)) {
    // The peer revoked first: the relationship is down on both sides.
    await writeRecord(userId, retryEvent, { ...c, status: 'succeeded', settledReason: 'peer-access-gone', lastFailureDetail: v.detail }, deps);
    deps.logger?.info?.('cmc/retry: revoke notice settled, peer access already gone', { retryEventId: retryEvent.id, status: v.status });
    return { outcome: 'succeeded', retryEventId: retryEvent.id };
  }
  if (v.outcome === 'failed-permanent') {
    await writeRecord(userId, retryEvent, {
      ...c,
      status: 'failed-permanent',
      attempts: v.attempts,
      lastFailureReason: v.refused === true ? 'cmc-handler-destination-refused' : (c.lastFailureReason ?? 'cmc-revoke-delivery-failed'),
      lastFailureDetail: v.detail,
    }, deps);
    deps.logger?.warn?.('cmc/retry: delivery failed-permanent (the counterparty was never told)', {
      retryEventId: retryEvent.id, originalType: c.originalType, attempts: v.attempts, reason: v.reason, status: v.status,
    });
    return { outcome: 'failed-permanent', retryEventId: retryEvent.id, attempts: v.attempts };
  }
  await writeRecord(userId, retryEvent, {
    ...c,
    attempts: v.attempts,
    lastFailureDetail: v.detail,
    nextAttemptAfter: v.nextAttemptAfter,
  }, deps);
  deps.logger?.debug?.('cmc/retry: delivery rescheduled', { retryEventId: retryEvent.id, attempts: v.attempts });
  return { outcome: 'rescheduled', retryEventId: retryEvent.id, attempts: v.attempts };
}

// -- Notices of deleted accounts ---------------------------------------------
//
// The account and its own queue are gone, so these notices (consent
// revocations, and the delegation teardown deliveries the host queues) wait
// in a core-level outbox (one row each, see the baseStorage
// DeletionNoticesLocalDB) handed in by the host. Same schedule and verdicts
// as a delivery record; a delivered row is deleted at once.

type DeletionNotice = {
  id: string;
  deletedUserId: string;
  accessId: string | null;
  apiEndpoint: string;
  path: string;
  body: unknown;
  attempts: number;
  nextAttemptAfter: number;
  status: 'pending' | 'failed-permanent';
  lastFailureReason: string | null;
  lastFailureDetail: unknown;
  createdAt: number;
};
type DeletionOutbox = {
  insert: (row: DeletionNotice) => Promise<void>;
  listDue: (now: number, limit: number) => Promise<DeletionNotice[]>;
  countPending: () => Promise<number>;
  update: (row: DeletionNotice) => Promise<boolean>;
  delete: (id: string) => Promise<boolean>;
  pruneFailedBefore: (createdBefore: number) => Promise<number>;
};

/**
 * Queue a notice of a deleted account whose first attempts failed retryably
 * (a consent revocation; the end of a delegation relationship: its release,
 * invite refusal or detach notice); first due on the delivery schedule.
 * Returns the row.
 */
async function enqueueDeletionNotice (params: {
  deletedUserId: string;
  accessId: string | null;
  delivery: { apiEndpoint: string; path: string; body: unknown };
  failureReason: string;
  failureDetail?: unknown;
  deps: { outbox: Pick<DeletionOutbox, 'insert'>; now?: () => number; logger?: CmcLogger };
}): Promise<DeletionNotice> {
  const { delivery, deps } = params;
  const now = (deps.now ?? Date.now)();
  const { createId } = require('@paralleldrive/cuid2');
  const row: DeletionNotice = {
    id: createId(),
    deletedUserId: params.deletedUserId,
    accessId: params.accessId,
    apiEndpoint: delivery.apiEndpoint,
    path: delivery.path,
    body: delivery.body,
    attempts: 1,
    nextAttemptAfter: honourRetryAfter({
      scheduled: nextDeliveryAttemptAt({ attempts: 1, now }), now, retryAfterMs: retryAfterHintOf(params.failureDetail), capMs: DELIVERY_RETRY_AFTER_MAX_MS,
    }),
    status: 'pending',
    lastFailureReason: params.failureReason,
    lastFailureDetail: params.failureDetail ?? null,
    createdAt: now,
  };
  await deps.outbox.insert(row);
  deps.logger?.info?.('cmc/retry: notice of a deleted account queued', {
    deletionNoticeId: row.id,
    deletedUserId: row.deletedUserId,
    accessId: row.accessId,
    host: stripCredentials(delivery.apiEndpoint),
    nextAttemptAfter: row.nextAttemptAfter,
  });
  return row;
}

/**
 * One pass over the outbox: the failed rows past their retention pruned,
 * then the due rows (oldest first, at most `limit`) sent once each. A row
 * past its whole schedule is retired unsent.
 */
async function runDeletionOutboxPass (params: {
  outbox: DeletionOutbox;
  deps: DeliveryAttemptDeps;
  limit?: number;
}): Promise<{
  processed: number;
  succeeded: number;
  settled: number;
  rescheduled: number;
  failedPermanent: number;
  pruned: number;
  pendingTotal: number;
}> {
  const { outbox, deps } = params;
  const limit = params.limit ?? 100;
  const now = (deps.now ?? Date.now)();
  const summary = { processed: 0, succeeded: 0, settled: 0, rescheduled: 0, failedPermanent: 0, pruned: 0, pendingTotal: 0 };
  const logOf = (row: DeletionNotice) => ({ deletionNoticeId: row.id, deletedUserId: row.deletedUserId, accessId: row.accessId });
  try {
    summary.pruned = await outbox.pruneFailedBefore(now - FAILED_RETENTION_MS);
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/retry: deletion outbox prune failed', { error: String((err as Error)?.message || err) });
  }
  let due: DeletionNotice[] = [];
  try {
    due = await outbox.listDue(now, limit);
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/retry: deletion outbox read failed', { error: String((err as Error)?.message || err) });
  }
  for (const row of due) {
    summary.processed += 1;
    try {
      if (row.apiEndpoint === '') {
        await outbox.update({
          ...row,
          apiEndpoint: '',
          status: 'failed-permanent',
          lastFailureReason: NOTICE_CREDENTIAL_UNREADABLE_REASON,
          lastFailureDetail: { retiredAt: now },
        });
        deps.logger?.warn?.('cmc/retry: a notice of a deleted account whose stored endpoint does not open was retired, not sent (the counterparty was never told)', {
          ...logOf(row), attempts: row.attempts,
        });
        summary.failedPermanent += 1;
        continue;
      }
      const host = stripCredentials(row.apiEndpoint);
      if (now - row.createdAt > DELIVERY_STALE_AFTER_MS) {
        await outbox.update({
          ...row,
          apiEndpoint: host,
          status: 'failed-permanent',
          lastFailureReason: STALE_REASON,
          lastFailureDetail: { enqueuedAt: row.createdAt, retiredAt: now },
        });
        deps.logger?.warn?.('cmc/retry: a notice of a deleted account older than its schedule was retired, not sent (the counterparty was never told)', {
          ...logOf(row), host, attempts: row.attempts,
        });
        summary.failedPermanent += 1;
        continue;
      }
      const v = await attemptDelivery({
        delivery: { apiEndpoint: row.apiEndpoint, path: row.path, body: row.body },
        attempts: row.attempts,
        now,
        purpose: 'revocation',
        deps,
        logContext: { deletionNoticeId: row.id },
      });
      if (v.outcome === 'succeeded') {
        await outbox.delete(row.id);
        deps.logger?.info?.('cmc/retry: notice of a deleted account delivered', { ...logOf(row), host, attempts: v.attempts });
        summary.succeeded += 1;
      } else if (v.outcome === 'failed-permanent' && isPeerAccessGone(v)) {
        await outbox.delete(row.id);
        deps.logger?.info?.('cmc/retry: notice of a deleted account settled, peer access already gone', { ...logOf(row), host, status: v.status });
        summary.settled += 1;
      } else if (v.outcome === 'failed-permanent') {
        await outbox.update({
          ...row,
          apiEndpoint: host,
          status: 'failed-permanent',
          attempts: v.attempts,
          lastFailureReason: v.refused === true ? 'cmc-handler-destination-refused' : (row.lastFailureReason ?? 'cmc-revoke-delivery-failed'),
          lastFailureDetail: v.detail ?? null,
        });
        deps.logger?.warn?.('cmc/retry: notice of a deleted account failed-permanent (the counterparty was never told)', {
          ...logOf(row), host, attempts: v.attempts, reason: v.reason, status: v.status,
        });
        summary.failedPermanent += 1;
      } else {
        await outbox.update({
          ...row,
          attempts: v.attempts,
          nextAttemptAfter: v.nextAttemptAfter!,
          lastFailureDetail: v.detail ?? null,
        });
        deps.logger?.debug?.('cmc/retry: notice of a deleted account rescheduled', { deletionNoticeId: row.id, attempts: v.attempts });
        summary.rescheduled += 1;
      }
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/retry: deletion outbox processing threw', { deletionNoticeId: row.id, error: String((err as Error)?.message || err) });
    }
  }
  try {
    summary.pendingTotal = await outbox.countPending();
  } catch (_e) { /* reported as 0 */ }
  return summary;
}

/** `modified` (write time, unix seconds) and `modifiedBy` for a retry event the plugin updates. */
function serverModification (deps: RetryDeps): { modified: number; modifiedBy: string } {
  return { modified: (deps.now ?? Date.now)() / 1000, modifiedBy: C.SYSTEM_ACCESS_ID };
}

/**
 * Process a single retry event: rebuild a synthetic trigger from
 * content, call dispatch, then either mark succeeded, increment attempts
 * (and schedule next), or mark failed-permanent on a non-retryable reason
 * or once MAX_ATTEMPTS is exhausted. A record whose credential does not
 * open, a stale one and a server-authored accept are retired first, never
 * dispatched; a delivery record goes to processDeliveryEvent.
 */
async function processRetryEvent (params: {
  userId: string;
  retryEvent: RetryEvent;
  deps: RetryDeps;
}): Promise<{
  outcome: 'succeeded' | 'rescheduled' | 'failed-permanent' | 'skipped-not-due' | 'skipped-non-pending';
  retryEventId?: string;
  attempts?: number;
}> {
  const { userId, deps } = params;
  const stored = params.retryEvent;
  const storedContent = stored?.content ?? {};

  if (storedContent.status !== 'pending') {
    return { outcome: 'skipped-non-pending', retryEventId: stored?.id };
  }
  const now = (deps.now ?? Date.now)();
  if (typeof storedContent.nextAttemptAfter === 'number' && storedContent.nextAttemptAfter > now) {
    return { outcome: 'skipped-not-due', retryEventId: stored?.id };
  }
  // A process without a seal cannot tell a record that does not open from
  // its own wiring fault: the record is left pending, never retired.
  if (credentialSeal == null && hasSealedString(storedContent)) {
    throw new Error('cmc/retry: no credential seal is configured, the sealed record is left pending');
  }
  // Its credentials opened; a record whose stored credential does not open
  // is retired, never sent (its peer, or its capability, is unknown).
  const opened = openRecord(userId, stored);
  const retryEvent = opened.record;
  const c = retryEvent.content;
  if (opened.unreadable.length > 0) {
    await writeRecord(userId, retryEvent, {
      ...c,
      status: 'failed-permanent',
      lastFailureReason: CREDENTIAL_UNREADABLE_REASON,
      lastFailureDetail: { unreadable: opened.unreadable, retiredAt: now / 1000 },
    }, deps);
    deps.logger?.warn?.('cmc/retry: a pending record whose stored credential does not open was retired, not sent (the key changed, or the record was moved)', {
      retryEventId: retryEvent.id, originalType: c.originalType, kind: c.delivery != null ? 'delivery' : 'trigger', unreadable: opened.unreadable,
    });
    await releaseFailedAcceptGrant({ userId, retryEvent, deps });
    return { outcome: 'failed-permanent', retryEventId: retryEvent.id, attempts: c.attempts ?? 1 };
  }
  // A record past its whole schedule is retired, never replayed.
  const staleAfter = c.delivery != null ? DELIVERY_STALE_AFTER_MS : STALE_AFTER_MS;
  if (typeof retryEvent.time === 'number' && now - retryEvent.time * 1000 > staleAfter) {
    await writeRecord(userId, retryEvent, {
      ...c,
      status: 'failed-permanent',
      lastFailureReason: STALE_REASON,
      lastFailureDetail: { enqueuedAt: retryEvent.time, retiredAt: now / 1000 },
    }, deps);
    deps.logger?.warn?.('cmc/retry: a pending record older than its schedule was retired, not replayed', {
      retryEventId: retryEvent.id, originalType: c.originalType, enqueuedAt: retryEvent.time, kind: c.delivery != null ? 'delivery' : 'trigger',
    });
    await releaseFailedAcceptGrant({ userId, retryEvent, deps });
    return { outcome: 'failed-permanent', retryEventId: retryEvent.id, attempts: c.attempts ?? 1 };
  }
  if (c.delivery != null) {
    return await processDeliveryEvent({ userId, retryEvent, deps, now });
  }
  if (isSystemAuthoredAccept(c)) {
    await writeRecord(userId, retryEvent, {
      ...c,
      status: 'failed-permanent',
      lastFailureReason: SYSTEM_AUTHORED_REASON,
      lastFailureDetail: { originalCreatedBy: c.originalCreatedBy ?? null, originalStreamIds: c.originalStreamIds ?? [] },
    }, deps);
    deps.logger?.warn?.('cmc/retry: a retried accept authored by the server was refused, not replayed', {
      retryEventId: retryEvent.id, originalEventId: c.originalEventId, originalCreatedBy: c.originalCreatedBy ?? null, originalStreamIds: c.originalStreamIds ?? [],
    });
    return { outcome: 'failed-permanent', retryEventId: retryEvent.id, attempts: c.attempts ?? 1 };
  }

  const syntheticTrigger: EventLike = {
    id: c.originalEventId ?? undefined,
    streamIds: c.originalStreamIds ?? [],
    type: c.originalType!,
    content: c.originalContent ?? {},
  };
  if (typeof c.originalCreatedBy === 'string') syntheticTrigger.createdBy = c.originalCreatedBy;

  // Tell the handler what the previous attempt reported, so it can avoid
  // repeating a step that already took effect (a revoke whose delivery
  // reached the peer before the local delete failed).
  const retryContext: RetryContext = {
    attempts: c.attempts ?? 1,
    lastFailureReason: c.lastFailureReason ?? null,
    lastFailureDetail: c.lastFailureDetail ?? null,
  };
  const dispatchDeps = deps.dispatchDeps != null && typeof deps.dispatchDeps === 'object'
    ? { ...deps.dispatchDeps, retryContext }
    : deps.dispatchDeps;
  const dispatched = await deps.dispatch({
    userId,
    event: syntheticTrigger,
    deps: dispatchDeps,
  });

  // A scope update this attempt applied, whatever came after: the next one
  // only delivers (the handler wrote the outcome on the dispatched copy).
  const outcome = syntheticTrigger.content as Record<string, unknown> | null | undefined;
  if (c.originalType === C.ET_SYSTEM_SCOPE_UPDATE && outcome?.applied === true) {
    const original: Record<string, unknown> = { ...((c.originalContent as Record<string, unknown> | null | undefined) ?? {}) };
    for (const field of C.SCOPE_UPDATE_OUTCOME_FIELDS) if (outcome[field] !== undefined) original[field] = outcome[field];
    c.originalContent = original;
  }

  // Success path: dispatch returned status 'completed' or 'delivered'.
  if (dispatched.status === 'completed' || dispatched.status === 'delivered') {
    await writeRecord(userId, retryEvent, { ...c, status: 'succeeded' }, deps);
    deps.logger?.debug?.('cmc/retry: succeeded', { retryEventId: retryEvent.id });
    return { outcome: 'succeeded', retryEventId: retryEvent.id };
  }

  // Failed again. Check if we should retry.
  const nextAttempts = (c.attempts ?? 1) + 1;
  if (nextAttempts > MAX_ATTEMPTS || !isRetryableReason(dispatched.reason ?? '', dispatched.detail)) {
    await writeRecord(userId, retryEvent, {
      ...c,
      status: 'failed-permanent',
      attempts: nextAttempts - 1,   // the loop attempts made; no next one
      lastFailureReason: dispatched.reason ?? 'unknown',
      lastFailureDetail: dispatched.detail ?? null,
    }, deps);
    deps.logger?.warn?.('cmc/retry: failed-permanent', {
      retryEventId: retryEvent.id,
      reason: dispatched.reason,
    });
    await releaseFailedAcceptGrant({ userId, retryEvent, deps });
    return { outcome: 'failed-permanent', retryEventId: retryEvent.id, attempts: nextAttempts - 1 };
  }

  // Reschedule.
  await writeRecord(userId, retryEvent, {
    ...c,
    attempts: nextAttempts,
    lastFailureReason: dispatched.reason ?? 'unknown',
    lastFailureDetail: dispatched.detail ?? null,
    nextAttemptAfter: honourRetryAfter({
      scheduled: nextAttemptAt({ attempts: nextAttempts, now }), now, retryAfterMs: retryAfterHintOf(dispatched.detail), capMs: RETRY_AFTER_MAX_MS,
    }),
  }, deps);
  deps.logger?.debug?.('cmc/retry: rescheduled', {
    retryEventId: retryEvent.id,
    attempts: nextAttempts,
  });
  return { outcome: 'rescheduled', retryEventId: retryEvent.id, attempts: nextAttempts };
}

/**
 * A `consent/accept-cmc` whose record ends failed-permanent never formed its
 * relationship, yet the data grant its first dispatch minted on this side is
 * kept for the retries (handleAccept rolls it back only on a 4xx or a refused
 * destination). It is deleted here: the grant matching the accept
 * (`clientData.cmc.acceptEventId`), unless the trigger says the accept
 * completed. Not for a server-authored accept record (never dispatched, it
 * minted nothing). Best effort: a failure is logged, the record stays
 * failed-permanent and the user can still delete the access.
 */
async function releaseFailedAcceptGrant (params: { userId: string; retryEvent: RetryEvent; deps: RetryDeps }): Promise<void> {
  const { userId, retryEvent, deps } = params;
  const c = retryEvent.content;
  if (c.originalType !== C.ET_ACCEPT || c.delivery != null || isSystemAuthoredAccept(c)) return;
  const acceptEventId = c.originalEventId;
  const accesses = deps.mall.accesses;
  if (typeof acceptEventId !== 'string' || acceptEventId.length === 0 || accesses?.delete == null) return;
  try {
    const trigger = deps.mall.events.getOne != null ? await deps.mall.events.getOne(userId, acceptEventId) : null;
    if ((trigger?.content as { status?: unknown } | undefined)?.status === 'completed') return;
    const grant = await findDataGrantByAcceptEventId({ mall: deps.mall, userId, acceptEventId });
    if (grant?.id == null) return;
    // The requester's back-channel arrived: an earlier delivery went through,
    // only its answer was lost. The relationship stands.
    if (hasBackChannel(grant)) {
      deps.logger?.info?.('cmc/retry: an accept failed for good but its grant carries the back-channel: kept', { retryEventId: retryEvent.id, acceptEventId });
      return;
    }
    await accesses.delete(userId, { id: grant.id });
    deps.logger?.info?.('cmc/retry: the data grant of an accept that never reached its counterparty was deleted', {
      retryEventId: retryEvent.id, acceptEventId, accessId: grant.id,
    });
  } catch (err: unknown) {
    deps.logger?.warn?.('cmc/retry: the data grant of an accept that failed for good could not be deleted', {
      retryEventId: retryEvent.id, acceptEventId, error: String((err as Error)?.message || err),
    });
  }
}

/**
 * True for a trigger record of a `consent/accept-cmc` the server authored:
 * `originalCreatedBy` is the system access id (`<accessId>` or
 * `<accessId> <callerId>`), or the record sits on `:_cmc:inbox` (an accept
 * there can only be the server's mirror, `inboxWriteHook` refuses a client's).
 */
function isSystemAuthoredAccept (c: RetryContent): boolean {
  if (c.originalType !== C.ET_ACCEPT) return false;
  const createdBy = c.originalCreatedBy;
  if (typeof createdBy === 'string') {
    const separatorIndex = createdBy.indexOf(' ');
    const accessId = separatorIndex === -1 ? createdBy : createdBy.slice(0, separatorIndex);
    if (accessId === C.SYSTEM_ACCESS_ID) return true;
  }
  return Array.isArray(c.originalStreamIds) && c.originalStreamIds.includes(C.NS_INBOX);
}

/**
 * True when a record in the retries stream carries positive evidence that
 * something other than the plugin wrote it, so it must never be dispatched.
 * The plugin enqueues through the mall (author stamped `system`), on the exact
 * `:_cmc:_internal:retries` stream, with the `cmc-internal/retry-cmc` type; a
 * production record always carries all three (the mall stamps `createdBy`).
 * Evidence of a foreign write:
 *   - a `createdBy` whose access id is not `system` (a crafted API write stamps
 *     the writing access's id);
 *   - a `type` other than the retry type;
 *   - a `streamIds` that does not include the retries stream (a legacy stream
 *     parented inside the queue; the loop's `{ any: [retries] }` read also
 *     returns descendant-stream events).
 * A field that is simply absent is not treated as evidence (it only happens in
 * unit fakes; the mall always stamps `createdBy` in production).
 */
function isForeignRetryRecord (ev: RetryEvent): boolean {
  if (ev == null) return false;
  if (typeof ev.createdBy === 'string' && ev.createdBy.length > 0) {
    const sep = ev.createdBy.indexOf(' ');
    const accessId = sep === -1 ? ev.createdBy : ev.createdBy.slice(0, sep);
    if (accessId !== C.SYSTEM_ACCESS_ID) return true;
  }
  if (typeof ev.type === 'string' && ev.type !== C.ET_RETRY) return true;
  if (Array.isArray(ev.streamIds) && ev.streamIds.length > 0 && !ev.streamIds.includes(C.NS_INTERNAL_RETRIES)) return true;
  return false;
}

/**
 * One pass of the retry loop: read the retries stream, prune terminal
 * records, scrub old clear ones, retire foreign pending ones, then process
 * up to `limit` due pending records, oldest first.
 */
async function runRetryLoop (params: {
  userId: string;
  deps: RetryDeps;
  limit?: number;
}): Promise<{
  processed: number;
  succeeded: number;
  rescheduled: number;
  failedPermanent: number;
  skipped: number;
  // Pending records seen, due or not (the idle back-off reads it).
  pendingTotal: number;
}> {
  const { userId, deps } = params;
  const limit = params.limit ?? 100;
  const now = (deps.now ?? Date.now)();

  // The stream read in pages (newest first), every record seen. A read that
  // fails (an account without the stream yet) is an empty queue.
  // Only DUE pending records are collected (a record scheduled hours ahead
  // must not fill the window and hide an older one that is due); the paging
  // goes on until `limit` due records or the end of the stream. Terminal
  // records to prune (a succeeded record at once, a failed-permanent one past
  // its retention) are collected and deleted AFTER the paging (a delete while
  // paging by skip would shift the later pages). The collected records are
  // processed oldest first: those are the closest to the stale threshold.
  const summary = { processed: 0, succeeded: 0, rescheduled: 0, failedPermanent: 0, skipped: 0, pendingTotal: 0 };
  const pending: RetryEvent[] = [];
  const toPrune: RetryEvent[] = [];
  const toRetire: RetryEvent[] = [];
  const toScrub: RetryEvent[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES && pending.length < limit; page++) {
    let events: RetryEvent[];
    try {
      events = await deps.mall.events.get(userId, {
        // The mall takes stream queries (`{ any: [...] }`), never bare ids: a
        // bare id resolves no store and the read throws.
        streams: [{ any: [C.NS_INTERNAL_RETRIES] }],
        limit: PAGE_SIZE,
        skip: page * PAGE_SIZE,
      });
    } catch (err: unknown) {
      if (page === 0) deps.logger?.debug?.('cmc/retry: queue read failed, treated as empty', { userId, error: String((err as Error)?.message || err) });
      break;
    }
    const list = Array.isArray(events) ? events : [];
    for (const ev of list) {
      if (ev?.id != null) {
        if (seen.has(ev.id)) continue;
        seen.add(ev.id);
      }
      const status = ev?.content?.status;
      if (status === 'pending') {
        summary.pendingTotal += 1;
        // Only records the plugin wrote are ever dispatched. A foreign record
        // (crafted, or a legacy stream parented inside the queue) is retired,
        // never run.
        if (isForeignRetryRecord(ev)) {
          summary.skipped += 1;
          if (ev?.id != null) toRetire.push(ev);
          continue;
        }
        const after = ev?.content?.nextAttemptAfter;
        const due = typeof after !== 'number' || after <= now;
        if (due && pending.length < limit) pending.push(ev);
        else summary.skipped += 1;
        continue;
      }
      summary.skipped += 1;
      const retired = status === 'succeeded' ||
        (status === 'failed-permanent' && typeof ev?.time === 'number' && now - ev.time * 1000 > FAILED_RETENTION_MS);
      if (retired && ev?.id != null) toPrune.push(ev);
      // A terminal record kept by an earlier release with its credential in
      // clear (a trigger's capability URL): scrubbed once.
      else if (ev?.id != null && hasClearCredential(ev.content)) toScrub.push(ev);
    }
    if (list.length < PAGE_SIZE) break;
  }
  if (deps.mall.events.delete != null) {
    for (const ev of toPrune) {
      try { await deps.mall.events.delete(userId, ev); } catch (_e) { /* pruned on a later pass */ }
    }
  }
  for (const ev of toScrub) {
    try {
      await writeRecord(userId, ev, ev.content, deps);
      deps.logger?.info?.('cmc/retry: a terminal record that still held a credential was scrubbed', { retryEventId: ev.id, status: ev.content?.status });
    } catch (_e) { /* scrubbed on a later pass */ }
  }
  // Retire foreign pending records once (so they are not re-scanned every pass),
  // without ever dispatching them.
  for (const ev of toRetire) {
    try {
      const record = openRecord(userId, ev).record;
      await writeRecord(userId, record, {
        ...(record.content ?? {}),
        status: 'failed-permanent',
        lastFailureReason: FOREIGN_RECORD_REASON,
        lastFailureDetail: { createdBy: ev.createdBy ?? null, type: ev.type ?? null },
      }, deps);
      deps.logger?.warn?.('cmc/retry: a record the plugin did not write was retired, never dispatched', {
        retryEventId: ev.id, type: ev.type, createdBy: ev.createdBy ?? null,
      });
    } catch (_e) { /* retired on a later pass */ }
  }
  const timeOf = (ev: RetryEvent): number => (typeof ev?.time === 'number' ? ev.time : 0);
  pending.sort((a, b) => timeOf(a) - timeOf(b));
  for (const ev of pending) {
    summary.processed += 1;
    try {
      const r = await processRetryEvent({ userId, retryEvent: ev, deps });
      if (r.outcome === 'succeeded') summary.succeeded += 1;
      else if (r.outcome === 'rescheduled') summary.rescheduled += 1;
      else if (r.outcome === 'failed-permanent') summary.failedPermanent += 1;
      else summary.skipped += 1;
    } catch (err: unknown) {
      if (isAccountGoneError(err)) {
        // The account was erased (or its erasure started) during this pass:
        // nothing more is written for it, the next pass no longer visits it.
        deps.logger?.info?.('cmc/retry: the account is erased, its queue is left', { retryEventId: ev.id });
        break;
      }
      deps.logger?.warn?.('cmc/retry: processing threw', {
        retryEventId: ev.id,
        error: String((err as Error)?.message || err),
      });
    }
  }
  return summary;
}

/**
 * Reason → retryable classifier. Mirrors outbound.isRetryableFailure for
 * the reasons surfaced by outbound (http-5xx, network, timeout); also
 * adds the dispatch-level reasons we consider retryable.
 *
 * Non-retryable reasons:
 *   - cmc-handler-wrong-type (programmer error)
 *   - cmc-handler-missing-capability-url
 *   - cmc-handler-counterparty-unknown
 *   - cmc-handler-data-grant-no-apiendpoint
 *   - cmc-handler-data-grant-name-conflict (name collision survives the
 *     uniquified retry: no attempt can converge)
 *   - cmc-handler-delivery-rejected (4xx), and the capability refusals
 *     reported in its place (consumed / invalidated / already accepted)
 *   - cmc-capability-access-not-found (the capability a link trigger or a
 *     delivered refuse names is not held, or no longer)
 *   - cmc-offer-empty-permissions
 *   - cmc-offer-invalid-permissions / cmc-granted-permissions-not-subset /
 *     cmc-insufficient-permissions (a refused permission set)
 *   - cmc-system-counterparty-access-not-found
 *   - cmc-system-no-remote-*
 *   - cmc-chat-counterparty-access-not-found
 *   - cmc-chat-no-remote-*
 *   - cmc-revoke-counterparty-missing
 *   - cmc-revoke-counterparty-access-not-found
 *   - cmc-revoke-forbidden (the writer may not delete the access)
 *
 * Retryable: the delivery-failed family (5xx / network / timeout) +
 * data-grant-create-failed (transient storage hiccup) +
 * delivery-threw (network exception) + cmc-revoke-delete-failed (a local
 * delete that threw and left the access in place).
 */
const NON_RETRYABLE_REASONS = new Set([
  // The destination may not be called: re-running cannot change that.
  'cmc-handler-destination-refused',
  'cmc-capability-destination-refused',
  'cmc-handler-wrong-type',
  'cmc-handler-missing-capability-url',
  'cmc-incoming-refuse-missing-capability-id',
  // The capability an invalidate-link trigger or a delivered refuse names is
  // not held by this account (never minted here, or deleted since): it does
  // not come back. The unprefixed spelling is the one earlier releases
  // recorded.
  CmcErrorIds.CAPABILITY_ACCESS_NOT_FOUND,
  'capability-access-not-found',
  // The invalidate trigger's stream does not hold the invite it names.
  'cmc-invalidate-link-scope-mismatch',
  // The capability URL no longer authenticates (unknown or expired token):
  // re-running cannot change that.
  'cmc-capability-invalid',
  'cmc-handler-counterparty-unknown',
  // A counterparty identity the endpoint does not bind, an offer not minted
  // by the requester's core, a back-channel on another endpoint: properties
  // of the stored event and of the peer's published template. (The
  // verification-unavailable reason is retryable.)
  CmcErrorIds.COUNTERPARTY_UNVERIFIED,
  // The operator's list excludes the counterparty's platform. A list changed
  // later does not replay old triggers: the person acts again.
  CmcErrorIds.PEER_HOST_NOT_ALLOWED,
  // Another counterparty of the account holds the slug: re-running finds it
  // again. (The check-failed reason is retryable.)
  CmcErrorIds.COUNTERPARTY_IDENTITY_CONFLICT,
  CmcErrorIds.CAPABILITY_OFFER_NOT_MINTED,
  CmcErrorIds.BACK_CHANNEL_ENDPOINT_MISMATCH,
  CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH,
  'cmc-handler-data-grant-no-apiendpoint',
  'cmc-handler-data-grant-name-conflict',
  // An accept given through a delegation that has ended: re-running finds
  // the same ended delegation.
  'cmc-handler-delegation-ended',
  'cmc-handler-delivery-rejected',
  // The capability's own refusals, reported instead of delivery-rejected.
  ...CAPABILITY_REFUSAL_IDS,
  'cmc-offer-empty-permissions',
  'cmc-offer-stream-not-offerable',
  // Refusals of the permission set itself. Their checks judge the offer, the
  // granted set and the accepting access; a replay re-runs the same checks
  // (the accepting access rebuilt from its stored row, refused when gone or
  // expired), so it cannot change the verdict.
  'cmc-offer-invalid-permissions',
  // The accepting account's address is not proved. A retry could complete the
  // accept long after it was reported failed, without a new approval: once
  // the address is proved the person accepts again.
  'cmc-verified-email-required',
  'cmc-granted-permissions-not-subset',
  'cmc-insufficient-permissions',
  'cmc-system-counterparty-access-not-found',
  'cmc-system-no-remote-apiendpoint',
  'cmc-system-no-remote-collector-stream',
  'cmc-system-stream-not-collector',
  'cmc-chat-counterparty-access-not-found',
  'cmc-chat-no-remote-apiendpoint',
  'cmc-chat-no-remote-chat-stream',
  'cmc-chat-stream-not-chat',
  'cmc-revoke-counterparty-missing',
  'cmc-revoke-counterparty-access-not-found',
  // The writer may not delete the relationship access. A replay runs without
  // the writer's request; re-running can only reach the same verdict, and a
  // replay must never be what carries out a revoke the writer was refused.
  CmcErrorIds.REVOKE_FORBIDDEN,
  // Wrong delivery stream is a property of the event, not of the moment:
  // re-running it can only reach the same verdict. Retrying would also hand a
  // peer probing this path six attempts instead of one.
  'cmc-back-channel-wrong-stream',
  'cmc-back-channel-wrong-type',
  // An accept whose content names another capability than its responses
  // stream: a property of the stored event.
  'cmc-incoming-accept-capability-mismatch',
  // An accept naming a counterparty whose relationship was made with another
  // endpoint: a property of the stored event and the relationship.
  'cmc-incoming-accept-counterparty-endpoint-mismatch',
  // An accept older than the one its relationship is paired with (a later
  // accept replaced it): re-running reaches the same verdict.
  CmcErrorIds.INCOMING_ACCEPT_SUPERSEDED,
  // An accept whose consent already ended (withdrawn, or replaced by a newer
  // accept of the same relationship): never minted or delivered again.
  CmcErrorIds.ACCEPT_WITHDRAWN,
  // Scope-update verdicts are properties of the stored request and grant;
  // re-running reaches the same answer.
  'cmc-scope-request-not-found',
  'cmc-scope-request-not-from-peer',
  'cmc-scope-request-stream-mismatch',
  'cmc-scope-request-expired',
  'cmc-scope-request-already-answered',
  'cmc-scope-request-invalid',
  'cmc-scope-update-target-not-counterparty',
  'cmc-scope-update-target-stream-mismatch',
  CmcErrorIds.SCOPE_UPDATE_TARGET_STALE,
  'cmc-scope-update-nothing-to-apply',
  // Group accounts. The mint type is never queued at all (dispatch
  // NEVER_ENQUEUE_TYPES); its reasons are listed as belt and braces. A
  // membership offer that asks too much, or a channel a member does not
  // have, do not change by re-running.
  'cmc-membership-permissions-invalid',
  'cmc-member-channel-not-supported',
  'cmc-member-access-not-member',
  'cmc-member-access-relationship-not-found',
  'cmc-member-access-scope-outside-membership',
  'cmc-member-access-permissions-not-subset',
  'cmc-member-access-expiry-out-of-range',
  'cmc-member-access-grant-not-delegable',
  'cmc-member-access-peer-rejected',
  'cmc-member-access-peer-unreachable',
  'cmc-member-access-membership-gone',
  'cmc-member-access-not-retryable',
  // The retry loop's own verdicts on a record.
  STALE_REASON,
  SYSTEM_AUTHORED_REASON,
  FOREIGN_RECORD_REASON,
  CREDENTIAL_UNREADABLE_REASON,
]);

function isRetryableReason (reason: string, detail?: { peerReason?: string; reason?: string } | null): boolean {
  if (NON_RETRYABLE_REASONS.has(reason)) return false;
  // A refused destination, whichever field the handler put it in.
  if (detail?.peerReason === 'refused' || detail?.reason === 'refused') return false;
  // A 408 / 429: the peer asks to come back later, whichever field carries it.
  if (detail?.peerReason === 'http-retry-later' || detail?.reason === 'http-retry-later') return true;
  // detail.peerReason carries the underlying outbound classification when
  // the dispatch wrapper converts it.
  if (detail?.peerReason === 'http-4xx') return false;
  if (detail?.peerReason === 'http-5xx') return true;
  if (detail?.peerReason === 'network') return true;
  if (detail?.peerReason === 'timeout') return true;
  // Unknown reasons default to retryable (cheap insurance: the queue
  // discards after MAX_ATTEMPTS anyway).
  return true;
}

export {
  MAX_ATTEMPTS,
  MAX_DELAY_MS,
  BACKOFF_BASE_MS,
  BACKOFF_MULTIPLIER,
  DELIVERY_MAX_ATTEMPTS,
  DELIVERY_MAX_DELAY_MS,
  DELIVERY_BACKOFF_BASE_MS,
  STALE_AFTER_MS,
  DELIVERY_STALE_AFTER_MS,
  FAILED_RETENTION_MS,
  RETRY_AFTER_MAX_MS,
  DELIVERY_RETRY_AFTER_MAX_MS,
  STALE_REASON,
  NOTICE_CREDENTIAL_UNREADABLE_REASON,
  SYSTEM_AUTHORED_REASON,
  FOREIGN_RECORD_REASON,
  CREDENTIAL_UNREADABLE_REASON,
  NON_RETRYABLE_REASONS,
  configureCredentialSeal,
  openRecord,
  nextAttemptAt,
  nextDeliveryAttemptAt,
  setDeliveryBackoffBaseMsForTests,
  honourRetryAfter,
  isRetryableReason,
  enqueueRetry,
  settleRecord,
  rearmRecord,
  enqueueDelivery,
  enqueueDeletionNotice,
  processRetryEvent,
  runRetryLoop,
  runDeletionOutboxPass,
};
export type { DeletionNotice, DeletionOutbox, CredentialSeal };
// Re-export for type-completeness (isRetryableFailure is the outbound-level
// classifier; tests may want to verify our two helpers stay aligned).
export { isRetryableFailure };
