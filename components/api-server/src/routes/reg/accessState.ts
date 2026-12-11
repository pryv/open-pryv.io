/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { StoredRequesterDisplay } from './requesterDisplay.ts';
const require = createRequire(import.meta.url);
/**
 * Access-request state store, core-local, backed by `cluster_kv` (a
 * master-held in-memory map that every worker of THIS core reaches over
 * the cluster IPC channel; an in-process map when there is no master).
 *
 * Why core-local: the poll URL handed to the app is the entry core's own
 * URL, so every read and write of a request lands on the core that
 * created it. Nothing about a request is needed on another core. Once
 * ACCEPTED, the state holds the app's access token (and an apiEndpoint
 * embedding it) plus the username, so it must not sit in the platform
 * store: that store is replicated to every core of the platform, on disk.
 *
 * Why not a per-worker Map: under `cluster.fork()` a POST lands on worker
 * A and the polls round-robin across workers (GH issue
 * pryv/open-pryv.io#67). The master-held map is shared by all workers.
 *
 * Trade-off: in memory only, so a core restart drops the requests in
 * flight; the user signs in again (the same trade-off as MFA sessions).
 *
 * Delivery: a terminal state (ACCEPTED, REFUSED, ERROR) is kept for a
 * short retention window after it is first read by a poll, then dropped,
 * so the credential does not linger for the whole request lifetime. The
 * window exists because clients read the ACCEPTED body more than once
 * (lib-js polls, then `connectFromKey` polls again).
 */

const crypto = require('node:crypto');
const { addressBucket } = require('middleware/src/clientIp.ts');
const { storeKeyHash } = require('business/src/auth/storeKeyHash.ts');

/** Random bytes of a request key: 192 bits, 32 base64url characters. */
const KEY_BYTES = 24;
const DEFAULT_TTL_MS = 3600 * 1000; // 1 hour
const NAMESPACE = 'access-request/';
/** Per-address lists of live requests. Not under NAMESPACE, so they never
 * count toward the core-wide ceiling. */
const IP_NAMESPACE = 'access-request-ip/';
/** Terminal states: the outcome is decided, only delivery is left. */
const TERMINAL_STATUSES = Object.freeze(['ACCEPTED', 'REFUSED', 'ERROR']);
/**
 * Bytes a decision may add to a request over its creation ceiling.
 *
 * A request is created at most `maxBytes` large (serialized). The claim of the
 * decide proof and the decision are then written over it (`decideChallenge`,
 * `openedAt`, `username`, `token`, `apiEndpoint`, the hand-off key, the
 * delegation hint, the consent-invite outcomes, ...), so a decision checked
 * against `maxBytes` itself could never be written on a request created just
 * under it. The decision write is checked against `maxBytes` plus this
 * headroom instead: the creation limit stays what the operator set, every
 * request created within it can be decided, and one stored request stays
 * bounded (by the sum, plus the few bytes of the delivery stamp).
 *
 * Sized for the largest legitimate accept, serialized as ASCII: the claim and
 * first read (about 100 bytes), a `username` of 60 characters, a `token` of
 * 256, an `apiEndpoint` carrying that token and a host of 253, the delegation
 * hint at its caps (two strings of 256 beside the username), the outcomes of 8
 * consent invites with both ids at their caps (256 each) and
 * `externalIdDeclined`: about 6.3 KB. A decision past it (a longer free-text
 * field, characters that serialize to several bytes) is refused like an
 * oversized creation, and the request is left as it was.
 */
const DECISION_HEADROOM_BYTES = 8 * 1024;

type BuildStateParams = {
  /** Lifetime of the access the app asks for, in SECONDS (an
   * `accesses.create` parameter the auth page applies), not of the request. */
  expireAfter?: number;
  /** Token the app asks the access to carry (`accesses.create` `token`). */
  token?: string;
  requestingAppId: string;
  requestedPermissions: unknown;
  languageCode?: string;
  returnURL?: string | null;
  oauthState?: unknown;
  clientData?: unknown;
  deviceName?: string | null;
  /** Resolved consent form, present ONLY when the request carried a
   * `consent` sidecar. Absence is meaningful: it is what keeps an
   * un-annotated request behaving exactly as it did before, and it is
   * what the ACCEPTED handler tests to decide whether to enforce. */
  consent?: unknown;
  /** Who the app wants the access for: 'allow' (the auth page may offer
   * the accounts the user controls), 'deny' (the signed-in account only),
   * or a username to preselect. Validated by the route; set only when sent. */
  actAs?: string;
  /** The access must be granted for an account the user manages, not for
   * the signed-in account. A hint the auth page enforces; validated by the
   * route (requires `actAs`); set only when sent and true. Not updatable. */
  actAsManagedOnly?: true;
  /** Delivery mode the app asked for. 'shared-secret' means the ACCEPTED
   * body must carry a one-time hand-off key instead of the token. Validated
   * by the route; set only when the app sent it. Absence keeps today's
   * inline delivery. */
  credentialHandoff?: 'shared-secret';
  /** Consent invites the user is asked to answer with the access, validated
   * by the route (`cmcInvites.ts`); set only when the app sent them. */
  cmcInvites?: unknown;
  /** External id the app wants linked to the account that signs in,
   * validated by the route; set only when the app sent one. The blinded
   * value is a claim credential: it goes back only in the pending poll body
   * (which the auth page needs, and which any holder of the key, the app
   * that sent it included, can read). */
  externalId?: StoredExternalId;
  /** Name, logo and purpose line the app declares for itself (a claim the
   * auth page shows as such), validated by the route (`requesterDisplay.ts`);
   * set only when sent and kept by the operator mode. Not updatable, and not
   * served once the request is decided (only the pending poll body has it). */
  requesterDisplay?: StoredRequesterDisplay;
  /** S256 challenge of a verifier only the requester holds (RFC 7636 shape),
   * validated by the route; set only when sent. Once set, the granted
   * credential is served only to a poll that shows the verifier. Not
   * updatable. */
  pollChallenge?: string;
};

type StoredExternalId = { namespace: string; label: string; blindedValue: string; mode: 'hint' | 'forced' };

type AccessState = {
  status: string;
  code: number;
  key: string;
  requestingAppId: string;
  requestedPermissions: unknown;
  languageCode: string;
  returnURL: string | null;
  oauthState: unknown;
  clientData: unknown;
  deviceName: string | null;
  /** See `BuildStateParams.expireAfter`: set only when the app sent one. */
  expireAfter?: number;
  /** See `BuildStateParams.consent`: set only for an annotated request. */
  consent?: unknown;
  /** See `BuildStateParams.actAsManagedOnly`: set only when sent and true. */
  actAsManagedOnly?: true;
  /** See `BuildStateParams.credentialHandoff`: set only for a request that
   * asked for shared-secret delivery. */
  credentialHandoff?: 'shared-secret';
  /** One-time credential hand-off descriptor, set on an ACCEPTED state that
   * delivers by shared secret. The token itself is NOT here: it lives in the
   * referenced one-time secret on the user's core. */
  handoff?: { type: 'shared-secret'; key: string };
  poll_rate_ms: number;
  createdAt: number;
  expiresAt: number;
  pollUrl?: string;
  authUrl?: string;
  /** First time a poll read the terminal state (ms epoch). */
  deliveredAt?: number;
  /** First time a poll read the pending state (ms epoch): from then on the
   * request lives its full lifetime, counted from creation. */
  openedAt?: number;
  /** The creator's address bucket, hashed (see `ipRefOf`), when the request
   * counts toward a per-address budget. Never part of a poll body. */
  ipRef?: string;
  /** See `BuildStateParams.externalId`. */
  externalId?: StoredExternalId;
  /** Set on an ACCEPTED state when the user declined to link the external id. */
  externalIdDeclined?: true;
  /** See `BuildStateParams.requesterDisplay`. */
  requesterDisplay?: StoredRequesterDisplay;
  /** See `BuildStateParams.pollChallenge`. Never part of a poll body. */
  pollChallenge?: string;
  /** S256 challenge of a verifier the auth page that first read the request
   * holds (see `claim`). Once set, only a post that shows the verifier
   * decides the request. Never part of any body, not updatable, never
   * replaced or removed. */
  decideChallenge?: string;
  [k: string]: unknown;
};

type KvClient = {
  get: (key: string) => Promise<unknown>;
  /** Resolves true when it wrote, false when `ifUnderPrefix` refused (the
   * namespace is full) or `ifEquals` did not match. A guarded write that
   * answers anything else is not trusted to have honoured the guard. */
  set: (key: string, value: unknown, opts?: { ttlMs?: number; ifUnderPrefix?: { prefix: string; max: number }; ifEquals?: unknown }) => Promise<boolean>;
  delete: (key: string) => Promise<void>;
};

/** One live request in a per-address list: its key and when it expires. */
type IpPlace = { k: string; e: number };

let kvClient: KvClient | null = null;

/** Lazily bound so a test can inject a client before first use. */
function getKv (): KvClient {
  if (kvClient == null) kvClient = require('messages/src/cluster_kv.ts').clientFor();
  return kvClient as KvClient;
}

/** Test seam: swap the store client (null restores the default). */
function _setKvClientForTests (client: KvClient | null): void {
  kvClient = client;
}

/** Keys created through this module in this process, so `clear()` (tests)
 * can drop them without wiping unrelated `cluster_kv` entries. Tracked in
 * test runs only: nothing removes a key on expiry, so in a server this set
 * would grow with every request. */
const TRACK_KEYS = process.env.NODE_ENV === 'test';
const knownKeys = new Set<string>();
const knownIpRefs = new Set<string>();

async function write (key: string, state: AccessState, expiresAt: number, maxLive?: number, ifEquals?: AccessState): Promise<boolean> {
  // cluster_kv treats a non-positive TTL as "never expires": clamp to 1 ms
  // so an already-past expiry drops the entry instead of pinning it.
  const ttlMs = Math.max(1, expiresAt - Date.now());
  const opts: { ttlMs: number; ifUnderPrefix?: { prefix: string; max: number }; ifEquals?: AccessState } = { ttlMs };
  if (maxLive != null && maxLive > 0) opts.ifUnderPrefix = { prefix: NAMESPACE, max: maxLive };
  if (ifEquals != null) opts.ifEquals = ifEquals;
  const stored = await getKv().set(NAMESPACE + key, state, opts);
  // A guarded write must say it wrote. Anything else (a refusal, or a client
  // that does not report one) counts as not written, so the ceiling cannot be
  // lifted, nor a compare-and-set passed, by an answer we do not understand.
  if ((opts.ifUnderPrefix != null || opts.ifEquals != null) && stored !== true) return false;
  if (TRACK_KEYS) knownKeys.add(key);
  return true;
}

/**
 * Generate a random key: KEY_BYTES random bytes in base64url (letters,
 * digits, `-` and `_`).
 */
function generateKey (): string {
  return crypto.randomBytes(KEY_BYTES).toString('base64url');
}

/**
 * Build a fresh access-request state in memory. Does NOT persist: the route
 * decorates the state with `pollUrl` / `authUrl` (computed from
 * core-affine routing) and then calls `persistNew()` to flush it to the
 * store in a single write.
 *
 * Splitting create into build + persist avoids a read-modify-write
 * round-trip we'd otherwise need to add the URLs after the initial save.
 *
 */
function buildState (params: BuildStateParams, opts: { unopenedTtlMs?: number } = {}): { key: string; state: AccessState; expiresAt: number } {
  const key = generateKey();
  // A request lives DEFAULT_TTL_MS, but only `unopenedTtlMs` (when shorter)
  // until a poll first reads it (`markOpened`): a request nobody ever reads
  // holds its place briefly. `expireAfter` is the lifetime of the ACCESS
  // (seconds), carried to the auth page below.
  const unopened = opts.unopenedTtlMs;
  const lifetime = (typeof unopened === 'number' && unopened > 0) ? Math.min(unopened, DEFAULT_TTL_MS) : DEFAULT_TTL_MS;
  const expiresAt = Date.now() + lifetime;
  const state: AccessState = {
    status: 'NEED_SIGNIN',
    code: 201,
    key,
    requestingAppId: params.requestingAppId,
    requestedPermissions: params.requestedPermissions,
    languageCode: params.languageCode || 'en',
    returnURL: params.returnURL ?? null,
    oauthState: params.oauthState || null,
    clientData: params.clientData || null,
    deviceName: params.deviceName || null,
    poll_rate_ms: 1000,
    createdAt: Date.now(),
    expiresAt
  };
  // Assigned only when present, never as `consent: undefined`: an
  // un-annotated state must not gain the key at all, so its poll body
  // stays byte-identical to what it was before consent forms existed.
  if (params.consent !== undefined) state.consent = params.consent;
  // Same rule for the access-creation parameters the auth page applies:
  // present only when the app sent them.
  if (typeof params.expireAfter === 'number' && Number.isFinite(params.expireAfter)) {
    state.expireAfter = params.expireAfter;
  }
  if (typeof params.token === 'string' && params.token !== '') state.token = params.token;
  if (typeof params.actAs === 'string') state.actAs = params.actAs;
  if (params.actAsManagedOnly === true) state.actAsManagedOnly = true;
  if (params.credentialHandoff === 'shared-secret') state.credentialHandoff = 'shared-secret';
  if (params.cmcInvites !== undefined) state.cmcInvites = params.cmcInvites;
  if (params.externalId !== undefined) state.externalId = params.externalId;
  if (params.requesterDisplay !== undefined) state.requesterDisplay = params.requesterDisplay;
  if (typeof params.pollChallenge === 'string') state.pollChallenge = params.pollChallenge;
  return { key, state, expiresAt };
}

// ----------------------------------------------------------------------
// Poll proof.
//
// The key reaches places a credential must not (the auth page URL, the app's
// return URL, proxy logs), so a request may carry the S256 challenge of a
// verifier only the requester holds (the PKCE shape, RFC 7636). The core
// keeps the challenge, never the verifier.
// ----------------------------------------------------------------------

/** A challenge: base64url (no padding) of a SHA-256 digest. Shared by the
 * poll proof and the decide proof. */
const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** A verifier: 43 to 128 characters of the RFC 7636 unreserved set. */
const S256_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

function isChallenge (value: unknown): value is string {
  return typeof value === 'string' && S256_CHALLENGE_RE.test(value);
}

/** Kept under its first name for the poll proof's callers. */
const isPollChallenge = isChallenge;

/** The S256 challenge of `verifier`. */
function pollChallengeOf (verifier: string): string {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** Constant-time equality of two challenges (ASCII strings). */
function sameChallenge (a: string, b: string): boolean {
  const left = Buffer.from(a, 'ascii');
  const right = Buffer.from(b, 'ascii');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Whether `verifier` (the raw header value, any type) proves `challenge`.
 * False for a missing or malformed challenge, and for a malformed verifier.
 */
function verifiesChallenge (challenge: unknown, verifier: unknown): boolean {
  if (!isChallenge(challenge)) return false;
  if (typeof verifier !== 'string' || !S256_VERIFIER_RE.test(verifier)) return false;
  return sameChallenge(pollChallengeOf(verifier), challenge);
}

/**
 * Whether `verifier` (the raw header value, any type) proves the challenge
 * the request was created with. False for a request without a challenge,
 * and for a malformed verifier.
 */
function verifiesPollChallenge (state: AccessState, verifier: unknown): boolean {
  return verifiesChallenge(state.pollChallenge, verifier);
}

/**
 * Whether `verifier` (the raw header value, any type) proves the challenge
 * the auth page claimed the request with. False for an unclaimed request,
 * and for a malformed verifier.
 */
function verifiesDecideChallenge (state: AccessState, verifier: unknown): boolean {
  return verifiesChallenge(state.decideChallenge, verifier);
}

/**
 * Persist an in-memory state to the store, unconditionally: no ceiling, no
 * size check, no compare-and-set. Used by `create()` and by tests; the
 * route's first write goes through `persistNew()` and its decision through
 * `update()`.
 *
 * @param [expiresAt] - defaults to `state.expiresAt`
 */
async function persist (key: string, state: AccessState, expiresAt?: number): Promise<void> {
  const ts = expiresAt ?? state.expiresAt;
  state.expiresAt = ts;
  await write(key, state, ts);
}

/**
 * First write of a NEW request, refused when this core already holds
 * `maxLive` of them. Returns whether it stored; throws a 'too-large'
 * rejection when the state is over `maxBytes` (0 or absent: no size check).
 *
 * Creating a request takes no credentials, so this is what keeps a flood of
 * them from filling the core's memory. The count and the write happen in one
 * step inside the store: counting first and writing after is a check-then-act
 * that every worker passes at the same moment.
 *
 * `maxLive` of 0 (or less) means no ceiling.
 */
async function persistNew (key: string, state: AccessState, expiresAt: number, maxLive: number, maxBytes?: number): Promise<boolean> {
  state.expiresAt = expiresAt;
  assertWithinSize(state, maxBytes);
  return await write(key, state, expiresAt, maxLive);
}

/**
 * Compatibility shim: build and write a request in one call, with none of
 * the ceilings of `persistNew()`. A mutation of the returned `state` is not
 * written back. The route does not use it (it calls `buildState()` then
 * `persistNew()`).
 */
async function create (params: BuildStateParams): Promise<{ key: string; state: AccessState }> {
  const built = buildState(params);
  await persist(built.key, built.state, built.expiresAt);
  return { key: built.key, state: built.state };
}

/**
 * Get an access request state.
 */
async function get (key: string): Promise<AccessState | null> {
  const value = await getKv().get(NAMESPACE + key) as AccessState | null;
  if (value == null) return null;
  // The store expires entries on its own clock; this guards a caller that
  // reads between expiry and the store's next sweep in a fallback store.
  if (typeof value.expiresAt === 'number' && Date.now() > value.expiresAt) return null;
  return value;
}

/**
 * Record that a poll has read a terminal state, and shorten its remaining
 * life to `retentionMs` from that first read. Later reads inside the window
 * are served unchanged; after it the key is unknown, exactly as on expiry.
 * A non-terminal state, an already-stamped state, or `retentionMs <= 0`
 * (retention disabled) is left as is.
 */
async function markDelivered (key: string, state: AccessState, retentionMs: number): Promise<void> {
  if (!TERMINAL_STATUSES.includes(state.status)) return;
  if (state.deliveredAt != null) return;
  if (!(retentionMs > 0)) return;
  const now = Date.now();
  state.deliveredAt = now;
  const expiresAt = Math.min(state.expiresAt, now + retentionMs);
  state.expiresAt = expiresAt;
  await write(key, state, expiresAt);
}

/**
 * Record that a poll has read a pending state for the first time, and give
 * the request its full lifetime, counted from its creation (it was created
 * with the shorter unopened lifetime). Both the auth page (when the user
 * lands on it) and the app (polling for the outcome) read the request right
 * away, so any first read counts, unless the route restricts it to the auth
 * page's read (`access:openedOnlyByAuthPage`). A state already opened, or
 * not pending, is left as is, and so is one that changed since it was read.
 */
async function markOpened (key: string, state: AccessState): Promise<void> {
  if (state.status !== 'NEED_SIGNIN' || state.openedAt != null) return;
  const now = Date.now();
  const createdAt = typeof state.createdAt === 'number' ? state.createdAt : now;
  const expiresAt = Math.max(state.expiresAt, createdAt + DEFAULT_TTL_MS);
  const next: AccessState = { ...state, openedAt: now, expiresAt };
  // Compare-and-set on the state as read: an outcome posted since then (or
  // another poll that opened it first) is never overwritten.
  const written = await getKv().set(NAMESPACE + key, next, { ttlMs: Math.max(1, expiresAt - now), ifEquals: state });
  if (written !== true) return;
  if (next.ipRef != null && expiresAt !== state.expiresAt) await moveIpPlace(next.ipRef, key, expiresAt);
}

/** What `claim` did: bound the request ('claimed'), found it bound to the
 * same challenge ('same') or to another one ('other'), found it decided
 * ('decided', with the decided state), or found no request ('unknown'). */
type ClaimOutcome =
  | { kind: 'claimed' | 'same' | 'decided'; state: AccessState }
  | { kind: 'other' | 'unknown' };

/**
 * Decide proof: bind a pending request to the S256 `challenge` of a verifier
 * the auth page keeps, on the page's first read. From then on only a post
 * that shows the verifier decides the request, and no other challenge can
 * bind it. The write also opens the request as `markOpened` does (full
 * lifetime from creation), in the same compare-and-set on the state as read;
 * on a lost race the request is read again, so a concurrent decision is
 * never overwritten and two concurrent claims bind exactly one challenge.
 * Not subject to the size ceiling: it adds a constant few bytes, and a
 * request created at the ceiling must still be claimable. The decision that
 * follows counts them within `DECISION_HEADROOM_BYTES`.
 */
async function claim (key: string, state: AccessState | null, challenge: string): Promise<ClaimOutcome> {
  let current = state;
  for (let tries = 0; tries < UPDATE_TRIES; tries++) {
    if (current == null) return { kind: 'unknown' };
    if (current.status !== 'NEED_SIGNIN') return { kind: 'decided', state: current };
    if (current.decideChallenge != null) {
      return sameChallenge(current.decideChallenge, challenge) ? { kind: 'same', state: current } : { kind: 'other' };
    }
    const now = Date.now();
    const createdAt = typeof current.createdAt === 'number' ? current.createdAt : now;
    const expiresAt = Math.max(current.expiresAt, createdAt + DEFAULT_TTL_MS);
    const next: AccessState = { ...current, decideChallenge: challenge, openedAt: current.openedAt ?? now, expiresAt };
    const written = await getKv().set(NAMESPACE + key, next, { ttlMs: Math.max(1, expiresAt - now), ifEquals: current });
    if (written === true) {
      if (next.ipRef != null && expiresAt !== current.expiresAt) await moveIpPlace(next.ipRef, key, expiresAt);
      return { kind: 'claimed', state: next };
    }
    current = await get(key);
  }
  throw new Error('access request not claimed: the request kept changing');
}

// ----------------------------------------------------------------------
// Per-address budget.
//
// Creating a request takes no credentials, so one caller could otherwise fill
// the core-wide ceiling alone and refuse every other app's sign-in. Each
// address bucket (an IPv4 address, or the /64 of an IPv6 one) keeps the list
// of the live requests it created, in its own key, updated with a
// compare-and-set so concurrent creations cannot pass the budget together. A
// request leaves the list when it is decided, removed, or expires.
// ----------------------------------------------------------------------

/**
 * The hashed address bucket a request counts toward, or null when the
 * transport carries no address. IPv6 addresses are grouped by /64 (one
 * subscriber's allocation); keyed hash (see storeKeyHash), so no client
 * address can be read back from the store.
 */
function ipRefOf (ip: string | null | undefined): string | null {
  if (ip == null || ip === '') return null;
  return storeKeyHash(addressBucket(ip)).slice(0, 32);
}

function asIpPlaces (value: unknown): IpPlace[] {
  if (!Array.isArray(value)) return [];
  return value.filter((p): p is IpPlace => p != null && typeof p === 'object' && typeof p.k === 'string' && typeof p.e === 'number');
}

/**
 * Rewrite a per-address list with a compare-and-set on what was read.
 * `change` returns the new list, or null to leave it (and stop). Answers the
 * outcome of the last call to `change` (true when written), false when the
 * write kept losing.
 */
async function updateIpPlaces (ipRef: string, change: (places: IpPlace[], now: number) => IpPlace[] | null): Promise<boolean> {
  const key = IP_NAMESPACE + ipRef;
  for (let tries = 0; tries < 20; tries++) {
    const previous = await getKv().get(key);
    const now = Date.now();
    const next = change(asIpPlaces(previous).filter((p) => p.e > now), now);
    if (next == null) return false;
    const ttlMs = Math.max(1, ...next.map((p) => p.e - now));
    if (await getKv().set(key, next, { ttlMs, ifEquals: previous ?? null })) {
      if (TRACK_KEYS) knownIpRefs.add(ipRef);
      return true;
    }
  }
  return false;
}

/**
 * Take a place for request `key` in the address's budget of `max` live
 * requests. Answers false when the budget is full (or the list kept
 * changing under concurrent creations: refused, never let through
 * uncounted).
 */
async function reserveIpPlace (ipRef: string, key: string, expiresAt: number, max: number): Promise<boolean> {
  return await updateIpPlaces(ipRef, (places) => {
    if (places.length >= max) return null;
    return [...places, { k: key, e: expiresAt }];
  });
}

/** Give the place of request `key` back. Best effort. */
async function releaseIpPlace (ipRef: string, key: string): Promise<void> {
  await updateIpPlaces(ipRef, (places) => {
    if (!places.some((p) => p.k === key)) return null;
    return places.filter((p) => p.k !== key);
  });
}

/** Follow a request whose expiry moved. Best effort. */
async function moveIpPlace (ipRef: string, key: string, expiresAt: number): Promise<void> {
  await updateIpPlaces(ipRef, (places) => {
    if (!places.some((p) => p.k === key)) return null;
    return places.map((p) => p.k === key ? { k: key, e: expiresAt } : p);
  });
}

/**
 * The ONLY fields an update may write.
 *
 * Whoever posts the outcome of the flow is exactly the party whose grant
 * the accept then verifies, so it must not be able to reach the rest of
 * the state. Assigning the request body wholesale let a poster send
 * `consent: null`, or a consent form of its own choosing, and so switch
 * the grant check off or narrow the offer to whatever it had minted.
 *
 * The server's record of what the APP asked for (`requestedPermissions`,
 * `consent`, `requestingAppId`, the URLs, the expiry) is not the poster's
 * to change, nor is the identity the app declared (`requesterDisplay`), nor
 * the poll challenge (`pollChallenge`), which would otherwise let a key holder
 * drop the proof the credential is waiting behind, nor the decide challenge
 * (`decideChallenge`), which would let a key holder unbind the request from
 * the auth page that claimed it.
 *
 * `delegation` is the display hint an auth page posts when it granted the
 * access on an account the user controls; the route validates its shape
 * before it gets here.
 *
 * `handoff` is the one-time credential hand-off descriptor for shared-secret
 * delivery; the route validates its shape (and that the request asked for it)
 * before it gets here. A state that carries `handoff` never carries `token`
 * (see `update()` below): the token moved into the referenced secret.
 *
 * `cmcInviteOutcomes` holds what the auth page did with each consent invite
 * of the request (one entry per invite); the route validates it against the
 * stored `cmcInvites`, which stays the app's and is not updatable.
 */
const UPDATABLE_FIELDS = Object.freeze([
  'status', 'username', 'token', 'apiEndpoint',
  'reasonId', 'message', 'delegation', 'handoff', 'cmcInviteOutcomes', 'externalIdDeclined'
]);

/** Of those, the ones that carry free text and so must be strings. Whoever
 * posts the outcome is unauthenticated (it holds the key, nothing else), and
 * an unchecked field takes whatever JSON the body carried: an object, or a
 * string as large as the body limit, held under that key until the request
 * expires. `delegation`, `handoff`, `cmcInviteOutcomes` and
 * `externalIdDeclined` are checked by the route. */
const STRING_UPDATABLE_FIELDS = Object.freeze([
  'username', 'token', 'apiEndpoint', 'reasonId', 'message'
]);

/** Marks a refusal the route turns into a status code rather than a 500. */
function rejection (kind: 'invalid-field' | 'too-large', message: string): Error {
  return Object.assign(new Error(message), { accessStateRejection: kind });
}

/** Thrown by `update` when the request already holds a decision; carries it. */
function decidedRejection (current: AccessState): Error {
  return Object.assign(new Error('This access request was already decided.'), { accessStateRejection: 'decided', decidedState: current });
}

/** Thrown by `update` when the request is bound to another decide challenge
 * than the one the caller checked (an auth page claimed it in between). */
function claimedRejection (): Error {
  return Object.assign(new Error('This access request was claimed by an auth page.'), { accessStateRejection: 'claimed' });
}

/** How many times `update` re-reads a pending request that changed under it. */
const UPDATE_TRIES = 5;

/**
 * Update an access request state (accept or refuse). Only
 * `UPDATABLE_FIELDS` are written; anything else in `update` is ignored.
 *
 * The first decision wins: the outcome is written only over the pending
 * request as read (compare-and-set), so a request that holds a decision
 * (already, or by a concurrent post) is never rewritten; `update` then
 * throws a 'decided' rejection carrying the stored state. A free-text field
 * that is not a string throws an 'invalid-field' rejection, a result over
 * `maxBytes` (the creation ceiling) plus `DECISION_HEADROOM_BYTES` a
 * 'too-large' one; both leave the request as it was. Answers
 * null for an unknown or expired key.
 *
 * `expectDecideChallenge`, when given (null: unclaimed), is the decide
 * challenge the caller checked the proof against. A request found bound to
 * another one (claimed since the caller read it) throws a 'claimed'
 * rejection before anything is written or served, decided or not.
 */
async function update (key: string, update: Partial<AccessState>, opts: { maxBytes?: number; expectDecideChallenge?: string | null } = {}): Promise<AccessState | null> {
  for (const field of STRING_UPDATABLE_FIELDS) {
    if (update[field] !== undefined && typeof update[field] !== 'string') {
      throw rejection('invalid-field', field + ' must be a string');
    }
  }
  for (let tries = 0; tries < UPDATE_TRIES; tries++) {
    const stored = await get(key);
    if (!stored) return null;
    if (opts.expectDecideChallenge !== undefined && (stored.decideChallenge ?? null) !== opts.expectDecideChallenge) {
      throw claimedRejection();
    }
    if (TERMINAL_STATUSES.includes(stored.status)) throw decidedRejection(stored);
    const state = await writeOutcome(key, stored, update, opts);
    // Not written: the request changed since it was read (a poll opened it,
    // or another post decided it). Read it again.
    if (state != null) return state;
  }
  throw new Error('access request outcome not written: the request kept changing');
}

/** One compare-and-set attempt of `update` over `stored`; null when the request changed meanwhile. */
async function writeOutcome (key: string, stored: AccessState, update: Partial<AccessState>, opts: { maxBytes?: number }): Promise<AccessState | null> {
  // Merge into a COPY, so that a refusal below leaves the stored request
  // exactly as it was. The store now detaches what it hands back, so this is
  // defence in depth rather than the only thing standing between a rejected
  // update and a mutated request.
  const state: AccessState = { ...stored };
  for (const field of UPDATABLE_FIELDS) {
    if (update[field] !== undefined) state[field] = update[field];
  }
  // Invariant: a hand-off state carries no token. The token moved into the
  // one-time secret, so drop whatever the state held: a token the request
  // had echoed (the app-requested token), or one a shape-L conversion just
  // wrote before the route decided to hand off. Deleting here (rather than
  // relying on the caller to omit it) keeps the invariant in one place.
  if (state.handoff != null) delete state.token;
  if (update.status === 'ACCEPTED') {
    state.code = 200;
  } else if (update.status === 'REFUSED' || update.status === 'ERROR') {
    state.code = 403;
  }
  // The ceiling applies to EVERY write of a request, not only its creation:
  // the outcome post rewrites the same entry, so a ceiling checked once at
  // creation would just move the exhaustion one call later. It is the
  // creation ceiling plus the headroom a decision may add (see
  // DECISION_HEADROOM_BYTES). Refusing before the write leaves the stored
  // request exactly as it was.
  assertWithinSize(state, decisionCeiling(opts.maxBytes));
  if (!await write(key, state, state.expiresAt, undefined, stored)) return null;
  // A decided request no longer counts toward its creator's budget.
  if (state.ipRef != null && TERMINAL_STATUSES.includes(state.status)) await releaseIpPlace(state.ipRef, key);
  return state;
}

/**
 * Refuse a state too large to be held. `maxBytes` of 0 (or absent) disables
 * the check. Measured on the serialized form, which is what crosses to the
 * store and what it holds per request.
 */
function assertWithinSize (state: AccessState, maxBytes?: number): void {
  if (maxBytes == null || !(maxBytes > 0)) return;
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > maxBytes) {
    throw rejection('too-large', 'This access request is too large to be held by the core.');
  }
}

/** The size ceiling of a decision write: the creation ceiling `maxBytes` plus
 * `DECISION_HEADROOM_BYTES`; 0 or absent (no ceiling) stays as is. */
function decisionCeiling (maxBytes?: number): number | undefined {
  if (maxBytes == null || !(maxBytes > 0)) return maxBytes;
  return maxBytes + DECISION_HEADROOM_BYTES;
}

/**
 * Delete an access request.
 */
async function remove (key: string): Promise<void> {
  const state = await get(key);
  await getKv().delete(NAMESPACE + key);
  knownKeys.delete(key);
  if (state?.ipRef != null) await releaseIpPlace(state.ipRef, key);
}

/**
 * Drop every request created through this module in this process (used by
 * tests), and the per-address lists it wrote. Entries created by other
 * processes, and unrelated `cluster_kv` entries such as MFA sessions, are
 * left alone.
 */
async function clear (): Promise<void> {
  for (const key of [...knownKeys]) await remove(key);
  for (const ipRef of [...knownIpRefs]) {
    await getKv().delete(IP_NAMESPACE + ipRef);
    knownIpRefs.delete(ipRef);
  }
}

export { buildState, persist, persistNew, create, get, markDelivered, markOpened, claim, update, remove, clear, ipRefOf, reserveIpPlace, releaseIpPlace, isChallenge, isPollChallenge, pollChallengeOf, verifiesChallenge, verifiesPollChallenge, verifiesDecideChallenge, TERMINAL_STATUSES, DECISION_HEADROOM_BYTES, _setKvClientForTests };
export type { AccessState, ClaimOutcome };
