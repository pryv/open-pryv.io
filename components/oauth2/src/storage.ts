/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: typed storage layer over PlatformDB's generic primitives.
 *
 * This module owns the OAuth-specific row shapes + key namespaces and
 * consumes the engine ONLY via two generic primitives:
 *
 *   - `setAccessState` / `getAccessState` / `deleteAccessState` /
 *     `consumeAccessState` / `setAccessStateIfAbsent` /
 *     `sweepExpiredAccessStates`: TTL'd ephemeral state (authorization
 *     codes, refresh tokens, session index, single-use markers).
 *     Lazy-expire built-in.
 *
 *   - `setPlatformKv` / `getPlatformKv` / `deletePlatformKv` /
 *     `listPlatformKvKeys` / `listPlatformKvEntries`: indefinite
 *     cluster-wide kv (client metadata, revoke tombstones). No TTL. Scans
 *     that need the values read them with `listPlatformKvEntries` (one query).
 *
 * Key prefixes are owned here, not the engine:
 *   - oauth-client/<clientId>: indefinite
 *     (a metadata-document client's id is `url~` + a digest of its URL)
 *   - oauth-ac/<sha256(code)>: 600s TTL; the exchange is served by
 *     the issuing core (`coreId` in the row)
 *   - oauth-rt/<coreId>/<sha256(token)>: sliding TTL with an absolute cap
 *     (`oauth:refreshTokenTTL`, default 30 d, `oauth:refreshTokenAbsoluteTTL`,
 *     default 90 d, or the client's own; per-core: refresh re-mints via
 *     home-core storage)
 *   - oauth-rt-used/<coreId>/<sha256(token)>: reuse-detection marker
 *   - oauth-at/<sha256(accessToken)>: session index (introspection,
 *     revocation), TTL = the session's expiry
 *   - oauth-launch-used/<sha256(burnId)>: a launch consented with (one
 *     consent per launch), TTL = the launch's expiry
 *   - oauth-client-binding/<clientId>: indefinite, the account a client
 *     registered with `accountBinding` serves (user id and core, no
 *     username), written once (first writer wins), removed by the operator
 *
 * PlatformDB is replicated to every core, so no credential is stored in it:
 * codes and refresh tokens appear only as SHA-256 digests in the key, rows
 * carry no access token, and the client row carries only a one-way
 * `clientSecretHash` (bcrypt). The codes and tokens are 256-bit random
 * values, so an unsalted SHA-256 is enough: there is no dictionary to
 * attack, and the digest is a lookup key, never compared. Code, refresh and
 * consumed-marker rows carry the user id only, never the username: the
 * serving core (always the user's home core) resolves the username from its
 * local users index.
 *
 * Legacy (pre-hash) rows: `oauth-refresh/` and `oauth-refresh-used/` rows are
 * re-keyed by each core at master boot (`rekeyLegacyRefreshTokens`);
 * `oauth-code/` rows (≤10 min, carrying the access token) are still read
 * once by `consumeCode` so an exchange in flight across an upgrade
 * completes. TODO: drop the legacy code read one release after it ships.
 */

import crypto from 'node:crypto';
import { loneSurrogates } from 'utils';
import type { PlatformDB, PlatformReadMode } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { PublicJwkSet } from './jwks.ts';

/** A granular Pryv permission entry, as in `accesses.create`. */
export interface GrantPermission {
  streamId: string;
  level: string;
}

/** A client's vetting status. */
export type ClientStatus = 'active' | 'suspended' | 'review';

/** One change of a client's status (the operator trail). */
export type ClientStatusLogEntry = {
  /** ms since epoch. */
  at: number;
  /** The operator account the CLI ran under. */
  by: string;
  from: ClientStatus;
  to: ClientStatus;
  /** `suspend`, `resume`, `review` (a vetted field changed), `approve`. */
  reason: string;
  /** The vetted fields the change was about (`redirectUris`, `scope`, `jwks`, `jwksUri`). */
  fields?: string[];
};

/** A display text: one string for every language, or one per language code. */
export type LocalizedText = string | Record<string, string>;

/** App-account-metadata cache row (cluster-wide, indefinite). */
export interface OAuthClient {
  clientId: string;
  redirectUris: string[];
  scope: string[];
  clientName?: string;
  clientUri?: string;
  logoUri?: string;
  grantTypes: string[];
  applicationType?: 'web' | 'native';
  /**
   * bcrypt hash of the client_secret: client authentication
   * (client_secret_basic / client_secret_post) wherever a client
   * authenticates (/oauth2/token, /revoke, /introspect).
   * One-way; cluster-wide caching is safe by design.
   */
  clientSecretHash?: string;
  jwksRef?: string;
  /**
   * Inline PUBLIC JWK Set used to verify `private_key_jwt` client-auth
   * assertions (RFC 7521/7523). EC P-256 / P-384 and RSA (2048 bits or
   * more) public keys; validated on write (private material is rejected,
   * a set of several keys needs a distinct `kid` on each).
   * A client with a jwks on file is CONFIDENTIAL: private_key_jwt
   * satisfies client authentication wherever client_secret_basic does.
   * Public keys, so cluster-wide caching is safe by design. Distinct
   * from the reserved `jwksRef` (a future by-reference pointer).
   */
  jwks?: PublicJwkSet;
  /**
   * User id of the Pryv account this OAuth client is promoted from
   * (`bin/oauth-client.js create <username>` resolves it on the account's
   * home core). Required for the client_credentials grant, whose minted
   * access targets that account's per-user storage (the app's own data, no
   * end user involved); the grant resolves the username locally, the row
   * never carries it. Rows written before this carry `accountUsername`
   * instead: read only through `legacyAccountUsername()`.
   */
  accountUserId?: string;
  /**
   * Named consent-offer references for the `cmc:<name>` scope
   * namespace. Each entry points at the capability URL of an
   * open-link `consent/request-cmc` offer published by the app's
   * account; /oauth2/authorize resolves the name through this map and
   * reads the offer's granular permissions + consent texts. The
   * `cmc:<name>` token must ALSO appear in `scope` to be requestable
   * (the standard registered-scope subset check applies).
   */
  cmcOffers?: Record<string, { capabilityUrl: string }>;
  /**
   * `registry`: a client registered by the operator with no app account
   * behind it; its `scope` is the MAXIMUM scope set, in the grammar of the
   * installed OAuth extension, and consent offers are synthesised from the
   * requested scope. Absent means `app-account` (rows written before this).
   */
  kind?: 'app-account' | 'registry';
  policyUri?: string;
  tosUri?: string;
  contacts?: string[];
  registeredBy?: string;
  registeredAt?: number;
  /**
   * Vetting status (absent reads as `active`). `suspended` (the operator's
   * `suspend`) and `review` (a registry client whose redirect URIs, keys or
   * scope changed without the operator's approval) refuse /authorize, the
   * consent, /token and introspection for this client, cluster-wide, and
   * the data API refuses its sessions while so.
   */
  status?: ClientStatus;
  /**
   * The status changes of the row, oldest first (who, when, why, which
   * fields), at most `MAX_STATUS_LOG` entries: the operator trail of the
   * vetting. Written by the operator CLI only; never shown to the extension.
   */
  statusLog?: ClientStatusLogEntry[];
  /**
   * Display texts registered by the operator: a string (every language) or a
   * map `{ <language code>: text }`. `clientName` stays the plain fallback.
   * Served on the consent offer, never taken from a request.
   */
  name?: LocalizedText;
  description?: LocalizedText;
  /** RFC 7591 `software_id`: the same software across its registrations. */
  softwareId?: string;
  /**
   * Regions (keys of the platform's `hostings` hierarchy) whose cores may
   * serve this client; absent or empty: every region.
   */
  regions?: string[];
  /**
   * Ceiling on the permission entries one authorization of this client may
   * request (never above the platform bound, `MAX_SYNTH_ENTRIES`).
   */
  maxEntries?: number;
  tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'private_key_jwt';
  /** Resource (`aud` / `resource`) values the client may request; non-empty means one is required. */
  allowedAudiences?: string[];
  /**
   * Registry clients: registered explicitly without an audience list (any
   * well-formed `aud` / `resource`, or none, accepted). A registry row needs one or the other.
   */
  anyAudience?: boolean;
  /**
   * Registry clients: plain-http redirect URIs on a non-loopback host were
   * accepted explicitly by the operator (refused otherwise).
   */
  allowInsecureRedirect?: boolean;
  /** Static extra fields of every token response for this client. */
  tokenResponseExtras?: Record<string, string | boolean | number>;
  launchTypes?: string[];
  /**
   * Registry clients: the subject the app sees for the user. `public` (the
   * default when absent): the user's stable internal id, or an alias when
   * the app asks for a pseudonym. `pairwise`: always an alias, one per user
   * and client (the alias of the user's grant for this client).
   */
  subjectType?: 'public' | 'pairwise';
  /**
   * Registry clients: features the operator lets this client's grants use.
   * A registry grant forbids `webhooks`, `secretSharing` and `accessCreation` unless listed
   * here (applied by the core at every consent, never shown).
   */
  allowFeatures?: string[];
  /**
   * Resource-server role: may call `/oauth2/introspect` (confidential
   * clients only: a secret or a key set on file).
   */
  canIntrospect?: boolean;
  /**
   * Resource-server role: may exchange (RFC 8693) a subject token whose
   * audience is one of `allowedAudiences` for a derived session of the same
   * user. Registry clients only, confidential, with a non-empty audience list.
   */
  canExchange?: boolean;
  /**
   * May exchange (RFC 8693) the token of a plain shared access it holds for a
   * read-only session of that account issued for one of `allowedAudiences`.
   * Registry clients only, confidential, with a non-empty audience list.
   */
  canExchangeAccess?: boolean;
  /**
   * Lifetime (seconds) of those sessions, at most 90 days, never past the
   * access's own expiry; with `canExchangeAccess` only. Absent: the client's
   * access-token lifetime. Not clamped to `oauth:accessTokenTTL`.
   */
  accessExchangeTTL?: number;
  /**
   * Registry clients: the client serves one account, the first that consents
   * to it (the binding is its own platform key, see `bindClientIfAbsent`), and
   * may then use `grant_type=client_credentials` for a short session under
   * that account's grant. Needs `private_key_jwt` and exactly one fixed
   * audience.
   */
  accountBinding?: boolean;
  /**
   * The secret the last `rotate-secret` replaced (bcrypt hash), accepted at
   * client authentication until `previousSecretExpiresAt` (ms since epoch).
   */
  previousSecretHash?: string;
  previousSecretExpiresAt?: number;
  /**
   * `private_key_jwt` by reference: an https URL where the client publishes
   * its public JWK Set (fetched with the counterparty-call guards, cached 5
   * minutes). Excludes an inline `jwks`.
   */
  jwksUri?: string;
  /**
   * The JWS algorithms this client's assertions may use (pinned); absent:
   * any supported algorithm that fits a key of its set.
   */
  tokenEndpointAuthSigningAlgs?: string[];
  /** Token lifetimes of this client (seconds), clamped to the platform's. */
  accessTokenTTL?: number;
  refreshTokenTTL?: number;
  refreshTokenAbsoluteTTL?: number;
  /** `false`: no refresh token is issued to, or redeemed by, this client. */
  offlineAccessAllowed?: boolean;
  dpopBoundAccessTokens?: boolean;
  /**
   * `metadata-document`: a client whose `client_id` is the https URL of its
   * client metadata document (`metadataUrl`), stored under a key derived from
   * it (`url~` + digest). Its identity and display fields come from the
   * document, what it may be granted from the operator's template.
   * `developer`: a registry client a Pryv account registered (`owner`), under
   * `oauth.clientRegistration` mode `delegated`. `operator`, or absent (rows
   * written before the field): a client registered by the operator.
   */
  origin?: 'operator' | 'metadata-document' | 'developer';
  /** A developer's client: the account that owns it (its publisher). */
  owner?: { userId: string };
  /**
   * A developer's client: its app review. `digest` covers the reviewed fields
   * (clientValidation.ts `VALIDATION_DIGEST_FIELDS`); a row whose fields no
   * longer match it is not App Validated. Absent on other clients (an
   * operator's client is App Validated by rule).
   */
  validation?: { app?: { v?: number; at: number; by: string; digest: string } };
  /**
   * A developer's client: a submission waiting for a reviewer (an app review
   * request). `digest` is the review digest of the registration submitted,
   * `eventId` the draft event it was read from (in the owner's account, on its
   * home core), `by` who submitted it. No draft content is stored here.
   */
  pending?: ClientPending;
  /**
   * A developer's client: the usernames of its testers (the owner is always
   * one and is not listed), read at consent when its level's policy is
   * `testers`. Not part of the review digest.
   */
  testers?: string[];
  /** The client's id on the wire (a metadata-document client). */
  metadataUrl?: string;
  /** The document's cache state (a metadata-document client), ms since epoch. */
  metadata?: ClientMetadataState;
  updatedAt: number;
}

/** A submission of a developer's client waiting for a reviewer (`OAuthClient.pending`). */
export interface ClientPending {
  digest: string;
  submittedAt: number;
  by: string;
  eventId: string;
  /**
   * The `modified` time of the draft event as submitted (seconds, the
   * event's own value): the version an approval applies is this one, compared
   * by equality (absent on a row written before it was recorded: the event's
   * `modified` is then compared with `submittedAt`).
   */
  eventModified?: number;
}

/** The cache state of a metadata-document client row. */
export interface ClientMetadataState {
  /** Last successful fetch. */
  fetchedAt: number;
  /** The row is used without a fetch until then. */
  expiresAt: number;
  /** Digest of what the row derives from the document and the template. */
  contentDigest: string;
  /** Last authorization request naming the client (written at most once an hour). */
  lastUsedAt: number;
  /** Where the client authentication method was read: the singular member, the plural one, or neither (`none`). */
  authMethodSource?: 'singular' | 'plural' | 'default';
  /** The first consent a user gave this client: from then on the row is permanent (else provisional). */
  firstConsentAt?: number;
  /** The operator fetched the document by hand (`refresh-metadata`): the row is permanent. */
  operatorRefreshedAt?: number;
}

/** Authorization-code lifetime: 10 minutes per RFC 6749 §4.1.2. */
export const CODE_TTL_SECONDS = 600;

/** When a code was issued: its `issuedAt`, or (a row written before it carried one) its expiry minus the code lifetime. */
export function codeIssuedAt (row: { issuedAt?: number; expiresAt: number }): number {
  return Number.isFinite(row.issuedAt) ? row.issuedAt as number : row.expiresAt - CODE_TTL_SECONDS * 1000;
}

/** Authorization code row (per-issuing-core, ≤10-min TTL). */
export interface OAuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  userId: string;
  scope: string[];
  expiresAt: number;
  /** Issue time (ms); a row without it reads `expiresAt - CODE_TTL_SECONDS` (`codeIssuedAt`). */
  issuedAt?: number;
  /**
   * The access is created at /accept time (when the user is
   * authenticated) on the user's core; its id rides here to the /token
   * exchange, which reads the token back from that core's own storage.
   * The token itself is never stored in this row. Optional so rows that
   * don't carry them still parse; the grant handler defends against missing.
   */
  accessId?: string;
  /** `core:id` of the core that minted the access (and must serve /token). */
  coreId?: string;
  /**
   * Granular-grant binding (cmc scopes): the durable consent record is
   * a data-grant access on the user's account; `permissions` is the
   * granted subset the short-TTL OAuth accesses are minted with.
   * Absent on coarse-scope rows.
   */
  dataGrantAccessId?: string;
  permissions?: GrantPermission[];
  /** Registry clients: the client kind, the core tokens and grammar tokens requested. */
  kind?: 'registry';
  coreTokens?: string[];
  grammarTokens?: string[];
  /** The `aud` / `resource` value the request named (the registered spelling when the client has a list). */
  audience?: string;
  /** OpenID Connect `nonce` of the authorization request, for the id_token. */
  nonce?: string;
  /** When the consenting user signed in (seconds), the id_token `auth_time`. */
  authTime?: number;
  /** The per-user issuer that issued the code (`oauth:perUserIssuer`); absent: the configured issuer. */
  issuer?: string;
}

/**
 * A code row read from the pre-hash `oauth-code/<code>` keyspace, which
 * carried the access token and apiEndpoint in the row. Flagged so the grant
 * uses those fields (and the HTTP orphan revoke) for this row only.
 */
export interface LegacyOAuthCode extends OAuthCode {
  legacy: true;
  accessToken?: string;
  apiEndpoint?: string;
}

/** Refresh-token row (per-issuing-core, sliding TTL + absolute cap; defaults 30 d and 90 d). */
export interface OAuthRefresh {
  clientId: string;
  userId: string;
  scope: string[];
  issuedAt: number;
  lastUsedAt: number;
  expiresAt: number;
  absoluteExpiresAt: number;
  /**
   * Granular-grant binding (cmc scopes): see OAuthCode. The refresh
   * grant re-reads the data-grant before re-minting: if it is gone
   * (revoked), the refresh chain dies with `invalid_grant`; otherwise
   * the re-mint uses `permissions` (this session's granted subset)
   * INTERSECTED with the data-grant's CURRENT permissions: consent
   * narrowing propagates at the next refresh, widening never happens
   * without a fresh consent.
   */
  dataGrantAccessId?: string;
  permissions?: GrantPermission[];
  /**
   * DPoP binding (RFC 9449): the RFC 7638 thumbprint of the client key
   * this chain is bound to. Set at issuance when the token request
   * carried a valid DPoP proof; every rotation must present a proof by
   * the SAME key, and the re-minted access inherits the binding. Absent
   * on Bearer chains; a chain never changes kind after issuance.
   */
  jkt?: string;
  /** Registry clients: see OAuthCode. */
  kind?: 'registry';
  coreTokens?: string[];
  grammarTokens?: string[];
  audience?: string;
  /** The per-user issuer the chain was issued by (see OAuthCode); absent: the configured issuer. */
  issuer?: string;
  /**
   * The session this chain currently backs (the access minted with the
   * refresh token now in this row), retired at the next rotation. Absent on
   * rows written before it existed: such a rotation retires nothing.
   */
  accessId?: string;
  /**
   * Registry clients: the launch context of the authorization (see
   * launchState.ts), carried to every session the chain mints.
   */
  launch?: { context: unknown; reach?: { id: string } };
}

/**
 * "Consumed marker": a short-lived shadow of a refresh row written the moment
 * it is rotated. Its presence when a token no longer resolves distinguishes
 * genuine REUSE (a rotated token replayed) from expired/never-issued. Carries
 * only what reuse-detection needs to revoke the chain, NO live credentials.
 * TTL matches the consumed row's remaining validity (bounded growth, swept by
 * sweepExpiredAccessStates). Cluster-wide storage, per-issuing-core key.
 *
 * `revoked`: the token was ended on purpose (its session deleted, revoked by
 * the client, or refused for good after the consume). A replay of it is not
 * theft evidence: it is refused without collapsing the chain, and a rotation
 * in flight never puts the row back.
 *
 * `rotated`: the rotation completed (the new refresh row and its session
 * index row are durable). Ending the session the token backed (its index row
 * names this token) then leaves the marker as it is: the token was already
 * replaced, so a replay of it is still reuse evidence. A bare marker (no
 * `rotated`) is a rotation in flight: ending it turns it `revoked`.
 */
export interface OAuthRefreshUsed {
  clientId: string;
  userId: string;
  dataGrantAccessId?: string;
  consumedAt: number; // Date.now() at rotation: drives the grace window
  revoked?: true;
  rotated?: true;
}

const PREFIX_CLIENT = 'oauth-client/';
const PREFIX_CLIENT_REVOKED = 'oauth-client-revoked/';
const PREFIX_CLIENT_BINDING = 'oauth-client-binding/';
const PREFIX_CODE = 'oauth-ac/';
const PREFIX_REFRESH = 'oauth-rt/';
const PREFIX_REFRESH_USED = 'oauth-rt-used/';
const PREFIX_SESSION = 'oauth-at/';
// Pre-hash keyspaces (raw secret in the key). Read for migration only.
const LEGACY_PREFIX_CODE = 'oauth-code/';
const LEGACY_PREFIX_REFRESH = 'oauth-refresh/';
const LEGACY_PREFIX_REFRESH_USED = 'oauth-refresh-used/';
const PREFIX_DPOP_JTI = 'dpop-jti/';
const PREFIX_CASSERT_JTI = 'oauth-cassert-jti/';
const PREFIX_OIDC_NONCE = 'oauth-nonce/';
const PREFIX_LAUNCH_USED = 'oauth-launch-used/';
const PREFIX_DPOP_JKT_REVOKED = 'dpop-jkt-revoked/';
const PREFIX_DPOP_JKT_SEEN = 'dpop-jkt-seen/';

// An RFC 7638 thumbprint is base64url(SHA-256(jwk)): 32 bytes → exactly 43
// unpadded base64url chars. Guarding writes on this shape means a typo'd jkt
// fails loud at the operator CLI instead of silently tombstoning nothing.
const JKT_RE = /^[A-Za-z0-9_-]{43}$/;

// --- Client metadata (indefinite, cluster-wide) --- //

/**
 * Whether a `client_id` can be registered, as an error message or null.
 *
 * The id is a KEY in the replicated platform store (`oauth-client/<id>`, the
 * revocation tombstone, `dpop-jkt-seen/<id>/…`), so a value carrying `/`
 * would build a key that reads as another record's. It also travels in URLs
 * and in the name of the access the grant mints, and a bounded length keeps
 * those keys small.
 *
 * The set is the unreserved characters of RFC 3986 MINUS `_`, which needs no
 * escaping in a URL but IS a single-character wildcard in SQL LIKE: both
 * engines refuse a prefix holding one, so an id carrying `_` would break the
 * prefix scans keyed on it (the DPoP keys seen by a client, which is what an
 * operator lists before revoking a leaked key).
 *
 * A canonical username satisfies this by construction, so the default
 * `client_id` (the app account's username) always passes. An ALIAS used in
 * its place is not guaranteed to, and is refused here rather than written to
 * a key that cannot be scanned.
 */
export function clientIdError (clientId: unknown): string | null {
  if (typeof clientId !== 'string' || clientId.length === 0) return 'client_id must not be empty';
  if (clientId.length < 4 || clientId.length > 64) return 'client_id must be 4 to 64 characters';
  if (!/^[A-Za-z0-9.~-]+$/.test(clientId)) {
    return 'client_id may only hold letters, digits, and the characters . ~ -';
  }
  // The keys of metadata-document clients (a URL as client_id) start with it.
  if (clientId.startsWith('url~')) return 'client_id may not start with "url~" (reserved for metadata-document clients)';
  return null;
}

export async function setClient (platform: PlatformDB, client: OAuthClient): Promise<void> {
  const payload = { ...client, clientId: client.clientId, updatedAt: client.updatedAt || Date.now() };
  await platform.setPlatformKv(PREFIX_CLIENT + client.clientId, JSON.stringify(payload));
  // NB: re-registering a revoked client id does NOT clear the tombstone. The
  // revoke is a token EPOCH (`revokedAt`): tokens minted BEFORE it stay dead,
  // tokens minted AFTER (a fresh registration mints new ones) are honoured, so
  // a compromised app's old sessions can't be resurrected by re-using its id,
  // and a concurrent revoke-vs-re-register can't lose the revoke.
}

/**
 * @param [read] for answers that are not written back (introspection), see
 *   `PlatformReadMode`.
 */
export async function getClient (platform: PlatformDB, clientId: string, read?: PlatformReadMode): Promise<OAuthClient | null> {
  if (typeof clientId !== 'string' || clientId.length === 0) return null;
  const raw = await platform.getPlatformKv(PREFIX_CLIENT + clientId, read);
  return raw == null ? null : JSON.parse(raw) as OAuthClient;
}

/**
 * Delete a provisional metadata-document client row (one no consent ever
 * reached), with no revoke tombstone: nothing was issued for it (the first
 * code is minted at the first consent), and a tombstone per discarded row
 * would load every core's revoke cache. Refuses any other id.
 */
export async function deleteClientRow (platform: PlatformDB, clientId: string): Promise<void> {
  if (typeof clientId !== 'string' || !clientId.startsWith('url~')) {
    throw new Error('deleteClientRow: a metadata-document client key (url~...) is expected');
  }
  await platform.deletePlatformKv(PREFIX_CLIENT + clientId);
}

export async function deleteClient (platform: PlatformDB, clientId: string): Promise<void> {
  if (typeof clientId !== 'string' || clientId.length === 0) {
    throw new Error('deleteClient: clientId required');
  }
  // Deleting the client row stops NEW grants + kills refresh; the tombstone
  // (below) is what makes the operator revoke reach LIVE access tokens
  // cluster-wide: the resource server rejects any oauth-session access whose
  // client is tombstoned (checked lazily, per-core cached). Cross-core-safe:
  // it is a PlatformDB write each core reads locally (cores are independent,
  // no cross-core bus).
  await platform.setPlatformKv(PREFIX_CLIENT_REVOKED + clientId, JSON.stringify({ revokedAt: Date.now() }));
  await platform.deletePlatformKv(PREFIX_CLIENT + clientId);
}

/**
 * The account username a client row written before `accountUserId` still
 * carries, or null. The one place that field is read (legacy grant path,
 * migration, CLI): the type deliberately does not declare it.
 */
export function legacyAccountUsername (client: OAuthClient): string | null {
  const value = (client as { accountUsername?: unknown }).accountUsername;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The row with its account reference converted to `accountUserId`
 * (`accountUsername` dropped; other fields, `updatedAt` included, kept).
 */
export function withAccountUserId (client: OAuthClient, accountUserId: string): OAuthClient {
  const { accountUsername: _dropped, ...rest } = client as OAuthClient & { accountUsername?: unknown };
  return { ...rest, accountUserId };
}

/**
 * Convert client rows that still carry `accountUsername` to `accountUserId`,
 * for the accounts this core hosts (`resolveAccountUserId` reads the local
 * index); rows of other cores' accounts are left to their home core, which is
 * also the only core that can serve their client_credentials grant. Run at
 * master boot before workers serve `/oauth2/token`. Idempotent. Returns the
 * number of rows converted.
 */
export async function migrateClientAccountIds (
  platform: PlatformDB, resolveAccountUserId: (username: string) => Promise<string | null>
): Promise<number> {
  let converted = 0;
  for (const clientId of await listClientIds(platform)) {
    try {
      const client = await getClient(platform, clientId);
      if (client == null) continue;
      const row = await convertClientAccount(client, resolveAccountUserId);
      if (row == null) continue;
      await setClient(platform, row);
      converted++;
    } catch (_err) {
      // One unreadable row (e.g. malformed JSON) must not stop the others.
      continue;
    }
  }
  return converted;
}

/**
 * The row converted to `accountUserId` when it still carries `accountUsername`
 * and the account resolves (an `accountUserId` already present is kept), or
 * null when there is nothing to convert or the account is not on this core.
 * Shared by the master-boot migration and the CLI `update`.
 */
export async function convertClientAccount (
  client: OAuthClient, resolveAccountUserId: (username: string) => Promise<string | null>
): Promise<OAuthClient | null> {
  const legacy = legacyAccountUsername(client);
  if (legacy == null) return null;
  const hasId = typeof client.accountUserId === 'string' && client.accountUserId.length > 0;
  const userId = hasId ? client.accountUserId as string : await resolveAccountUserId(legacy);
  return userId == null ? null : withAccountUserId(client, userId);
}

export async function listClientIds (platform: PlatformDB): Promise<string[]> {
  const keys = await platform.listPlatformKvKeys(PREFIX_CLIENT);
  return keys.map((k) => k.slice(PREFIX_CLIENT.length)).sort();
}

/**
 * Every client row in one query, in the order of `listClientIds` (by id); a
 * stored value that does not parse to an object is skipped. For the scans
 * that read every row (the review list), instead of one read per id.
 */
export async function listClients (platform: PlatformDB): Promise<OAuthClient[]> {
  const rows: Array<{ id: string; row: OAuthClient }> = [];
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_CLIENT)) {
    let row: unknown;
    try { row = JSON.parse(value); } catch { continue; }
    if (row == null || typeof row !== 'object' || Array.isArray(row)) continue;
    rows.push({ id: key.slice(PREFIX_CLIENT.length), row: row as OAuthClient });
  }
  return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((e) => e.row);
}

// --- Client revoke tombstones (indefinite, cluster-wide) --- //
//
// A tombstone marks a clientId whose LIVE access tokens must stop working, even
// before they expire. `deleteClient` writes it; `setClient` (re-register) does
// NOT clear it (the revoke is a token epoch, see the note in `setClient`). The
// resource-server validation path consults these (per-core cached) to reject a
// revoked client's oauth-session accesses minted before the epoch.

/**
 * The revoke epoch (ms) for a clientId, or null if it carries no tombstone.
 * @param [read] for answers that are not written back (introspection), see
 *   `PlatformReadMode`.
 */
export async function getRevokedAt (platform: PlatformDB, clientId: string, read?: PlatformReadMode): Promise<number | null> {
  if (typeof clientId !== 'string' || clientId.length === 0) return null;
  const raw = await platform.getPlatformKv(PREFIX_CLIENT_REVOKED + clientId, read);
  if (raw == null) return null;
  return revokeEpochOf(raw);
}

/**
 * The epoch an unreadable client tombstone reads as. Fails closed, like a
 * corrupt DPoP key tombstone: every artefact of the client is void (a new
 * registration's too) until an operator rewrites or removes the tombstone,
 * and the prune never drops it.
 */
export const UNREADABLE_REVOKE_EPOCH = Number.MAX_SAFE_INTEGER;

/** The epoch (ms) of a stored tombstone value; not JSON, or no positive `revokedAt`: `UNREADABLE_REVOKE_EPOCH`. */
function revokeEpochOf (raw: string): number {
  let at = NaN;
  try { at = Number(JSON.parse(raw)?.revokedAt); } catch { at = NaN; }
  return Number.isFinite(at) && at > 0 ? at : UNREADABLE_REVOKE_EPOCH;
}

/**
 * Clock margin of the revoke epoch (ms): the epoch is read on the clock of the
 * process that ran the revoke (an operator's shell, maybe not a core), an
 * artefact's issue time on the clock of the core that issued it. The CLI host
 * and the cores are expected
 * NTP-synced; a skew above this is an operations fault the margin does not cover.
 */
export const REVOKE_CLOCK_MARGIN_MS = 5000;
let revokeClockMarginMs = REVOKE_CLOCK_MARGIN_MS;

/**
 * Whether an artefact (code, refresh token, session, derived session,
 * consent grant) issued at `issuedMs` is void under the client's revoke epoch
 * `revokedAt` (ms, null: never revoked): issued at or before it, or up to
 * `REVOKE_CLOCK_MARGIN_MS` after it. The one comparison every check uses.
 */
export function issuedBeforeClientRevoke (issuedMs: number, revokedAt: number | null): boolean {
  return revokedAt != null && issuedMs <= revokedAt + revokeClockMarginMs;
}

/** Tests: another revoke clock margin (null: back to `REVOKE_CLOCK_MARGIN_MS`). */
export function _setRevokeClockMarginForTests (ms: number | null): void {
  revokeClockMarginMs = ms ?? REVOKE_CLOCK_MARGIN_MS;
}

/** True when the clientId carries a revoke tombstone (any epoch). */
export async function isClientRevoked (platform: PlatformDB, clientId: string): Promise<boolean> {
  return (await getRevokedAt(platform, clientId)) != null;
}

/** All tombstoned clients with their revoke epochs (the per-core cache loads this). */
export async function listRevokedClients (platform: PlatformDB): Promise<Array<{ clientId: string; revokedAt: number }>> {
  const out: Array<{ clientId: string; revokedAt: number }> = [];
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_CLIENT_REVOKED)) {
    const clientId = key.slice(PREFIX_CLIENT_REVOKED.length);
    out.push({ clientId, revokedAt: revokeEpochOf(value) });
  }
  return out;
}

/** All currently-tombstoned client ids (CLI listing / prune). */
export async function listRevokedClientIds (platform: PlatformDB): Promise<string[]> {
  const keys = await platform.listPlatformKvKeys(PREFIX_CLIENT_REVOKED);
  return keys.map((k) => k.slice(PREFIX_CLIENT_REVOKED.length));
}

/**
 * Drop tombstones older than `maxAgeMs` (to be chosen above the longest token
 * lifetime: a revoked client's tokens are all expired by then, so the
 * marker's job is done). An unreadable tombstone is enforced, never pruned
 * (see `UNREADABLE_REVOKE_EPOCH`). Optional housekeeping; the
 * set is tiny, so this is not required for correctness. Returns the count pruned.
 */
export async function pruneRevokedClients (platform: PlatformDB, maxAgeMs: number, now: number = Date.now()): Promise<number> {
  // A client bound to one account keeps its tombstone while the binding
  // lives: the bound account's consent grant has no expiry, so the epoch is
  // what keeps a grant given to a revoked registration from serving a
  // registration made later under the same id (`unbind` makes it prunable).
  const bound = new Set((await platform.listPlatformKvKeys(PREFIX_CLIENT_BINDING)).map((k) => k.slice(PREFIX_CLIENT_BINDING.length)));
  let pruned = 0;
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_CLIENT_REVOKED)) {
    if (bound.has(key.slice(PREFIX_CLIENT_REVOKED.length))) continue;
    const revokedAt = revokeEpochOf(value);
    if (revokedAt !== UNREADABLE_REVOKE_EPOCH && now - revokedAt > maxAgeMs) { await platform.deletePlatformKv(key); pruned++; }
  }
  return pruned;
}

// --- Client account bindings (indefinite, cluster-wide) --- //
//
// The account a client registered with `accountBinding` serves: its own key,
// not a field of the client row (a server write to the row during a consent
// would change the row version the consent was shown for). Written once, by
// the operator's `bind` (an atomic insert-if-absent); a consent only reads it
// (bindings a first consent wrote in an earlier release are kept as they
// are); kept when the grant is deleted, so nobody else can take
// the client meanwhile; removed by the operator only (`unbind`). Carries the
// user id and the core it was made on (a routing hint), never a username.

/** The account a bound client serves. `boundAt`: ms since epoch. */
export type ClientBinding = { userId: string; coreId: string; boundAt: number };

function bindingOf (raw: string): ClientBinding {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const b = parsed as Partial<ClientBinding> | null;
  if (b == null || typeof b !== 'object' || typeof b.userId !== 'string' || b.userId.length === 0 ||
      typeof b.coreId !== 'string' || !Number.isFinite(b.boundAt)) {
    // Fails closed: an unreadable binding is never read as "unbound".
    throw new Error('oauth client binding: unreadable stored value');
  }
  return { userId: b.userId, coreId: b.coreId, boundAt: b.boundAt as number };
}

/**
 * The account `clientId` is bound to, or null when none. Throws on a store
 * failure or an unreadable value (never answers "unbound" then).
 */
export async function getClientBinding (platform: PlatformDB, clientId: string, read?: PlatformReadMode): Promise<ClientBinding | null> {
  if (typeof clientId !== 'string' || clientId.length === 0) return null;
  const raw = await platform.getPlatformKv(PREFIX_CLIENT_BINDING + clientId, read);
  return raw == null ? null : bindingOf(raw);
}

/**
 * Bind `clientId` to `binding` unless it is bound already. Resolves to the
 * binding in force (this one when `created`, else the one written first).
 */
export async function bindClientIfAbsent (platform: PlatformDB, clientId: string, binding: ClientBinding): Promise<{ binding: ClientBinding; created: boolean }> {
  if (typeof clientId !== 'string' || clientId.length === 0) throw new Error('bindClientIfAbsent: clientId required');
  const value = JSON.stringify({ userId: binding.userId, coreId: binding.coreId, boundAt: binding.boundAt });
  if (await platform.setPlatformKvIfAbsent(PREFIX_CLIENT_BINDING + clientId, value)) return { binding: bindingOf(value), created: true };
  const current = await getClientBinding(platform, clientId);
  // Removed between the two calls (an operator unbind): nobody holds it, not taken here.
  if (current == null) throw new Error('bindClientIfAbsent: the binding changed meanwhile, retry');
  return { binding: current, created: false };
}

/**
 * Remove the binding of `clientId`. With `expected`, only when it is still
 * that one (a consent undoing its own write never removes another's).
 * Resolves to whether a binding was removed.
 */
export async function deleteClientBinding (platform: PlatformDB, clientId: string, expected?: ClientBinding): Promise<boolean> {
  if (typeof clientId !== 'string' || clientId.length === 0) throw new Error('deleteClientBinding: clientId required');
  const key = PREFIX_CLIENT_BINDING + clientId;
  if (expected == null) {
    const present = await platform.getPlatformKv(key);
    if (present == null) return false;
    await platform.deletePlatformKv(key);
    return true;
  }
  return await platform.replacePlatformKvIfValue(key,
    JSON.stringify({ userId: expected.userId, coreId: expected.coreId, boundAt: expected.boundAt }), null);
}

// --- Authorization codes (≤10-min TTL, served by the issuing core) --- //
//
// The row carries the id of the access minted at `/accept`, never its token:
// the `/token` exchange reads the token from the issuing core's own storage
// (`coreId` in the row), so a code exchange is home-core-pinned like the
// refresh grant and like the issuer resolution in wellKnown.ts. The key is
// the SHA-256 of the code; single-use stays atomic via consumeAccessState.

export async function setCode (
  platform: PlatformDB, code: string, payload: OAuthCode
): Promise<void> {
  await platform.setAccessState(
    codeKey(code),
    payload,
    payload.expiresAt
  );
}

export async function getCode (platform: PlatformDB, code: string): Promise<OAuthCode | null> {
  const entry = await platform.getAccessState(codeKey(code));
  return entry == null ? null : (entry.value as OAuthCode);
}

export async function deleteCode (platform: PlatformDB, code: string): Promise<void> {
  await platform.deleteAccessState(codeKey(code));
}

/**
 * Atomic single-use consume of an authorization code: returns the row AND
 * deletes it in one linearized op, or null if absent/expired/already used.
 * Use this instead of getCode + deleteCode: those race, letting two
 * concurrent `/token` submissions of one code both mint a chain.
 */
export async function consumeCode (platform: PlatformDB, code: string): Promise<OAuthCode | LegacyOAuthCode | null> {
  const entry = await platform.consumeAccessState(codeKey(code));
  if (entry != null) return entry.value as OAuthCode;
  // A code minted before the upgrade (raw key, token in the row).
  const legacy = await platform.consumeAccessState(LEGACY_PREFIX_CODE + code);
  return legacy == null ? null : { ...(legacy.value as OAuthCode), legacy: true };
}

// --- Session index (cluster-wide, TTL = session expiry) --- //

/**
 * Where an OAuth session token lives, keyed by its SHA-256, written when a
 * session is minted at consent, by a refresh, by a token exchange or by the
 * client_credentials grant (see sessionIndex.ts): lets any core tell which
 * user, client and core a token belongs to (token introspection and
 * revocation read it). No token, no username, no alias in the row.
 */
export interface OAuthSessionIndex {
  userId: string;
  accessId: string;
  clientId: string;
  coreId: string;
  dataGrantAccessId?: string;
  coreTokens?: string[];
  grammarTokens?: string[];
  audience?: string;
  expiresAt: number;
  /**
   * SHA-256 of the refresh token issued with this session (refresh rows live
   * under `coreId`), so deleting the session ends its refresh chain. Absent
   * when no refresh token was issued, and on rows written before it existed.
   */
  refreshTokenHash?: string;
  /**
   * A derived session (token exchange): `clientId` is the resource server
   * that exchanged, `subjectClientId` the client the subject token was
   * issued to, `subjectAccessId` the subject session. Never a subject itself.
   */
  exchange?: { subjectClientId: string; subjectAccessId: string };
}

export async function setSessionIndex (
  platform: PlatformDB, accessToken: string, payload: OAuthSessionIndex
): Promise<void> {
  await platform.setAccessState(PREFIX_SESSION + hashSecret(accessToken), payload, payload.expiresAt);
}

/**
 * @param [read] for answers that are not written back (introspection), see
 *   `PlatformReadMode`.
 */
export async function getSessionIndex (platform: PlatformDB, accessToken: string, read?: PlatformReadMode): Promise<OAuthSessionIndex | null> {
  const entry = await platform.getAccessState(PREFIX_SESSION + hashSecret(accessToken), read);
  return entry == null ? null : (entry.value as OAuthSessionIndex);
}

/**
 * Record on a session's index row the refresh token issued with it (code
 * exchange: the row was written at consent, before the refresh token
 * existed). No-op when the row is absent (its write failed, or it expired).
 */
export async function setSessionIndexRefresh (
  platform: PlatformDB, accessToken: string, refreshToken: string
): Promise<void> {
  const key = PREFIX_SESSION + hashSecret(accessToken);
  const entry = await platform.getAccessState(key);
  if (entry == null) return;
  await platform.setAccessState(key, { ...(entry.value as OAuthSessionIndex), refreshTokenHash: hashSecret(refreshToken) }, entry.expiresAt);
}

export async function deleteSessionIndex (platform: PlatformDB, accessToken: string): Promise<void> {
  await platform.deleteAccessState(PREFIX_SESSION + hashSecret(accessToken));
}

// --- Refresh tokens (per-core, sliding TTL with absolute cap) --- //

export async function setRefresh (
  platform: PlatformDB, coreId: string, token: string, payload: OAuthRefresh
): Promise<void> {
  // Use the SOONER of expiresAt (sliding) and absoluteExpiresAt as the
  // access-state ttl boundary: lazy-expire then enforces both.
  const ttl = Math.min(
    typeof payload.expiresAt === 'number' ? payload.expiresAt : Number.POSITIVE_INFINITY,
    typeof payload.absoluteExpiresAt === 'number' ? payload.absoluteExpiresAt : Number.POSITIVE_INFINITY
  );
  await platform.setAccessState(refreshKey(coreId, token), payload, ttl);
}

export async function getRefresh (platform: PlatformDB, coreId: string, token: string): Promise<OAuthRefresh | null> {
  const entry = await platform.getAccessState(refreshKey(coreId, token));
  return entry == null ? null : (entry.value as OAuthRefresh);
}

export async function deleteRefresh (platform: PlatformDB, coreId: string, token: string): Promise<void> {
  await platform.deleteAccessState(refreshKey(coreId, token));
}

/**
 * Atomic single-use consume of a refresh token: returns the row AND deletes
 * it in one linearized op, or null if absent/expired/already rotated. Use
 * this instead of getRefresh + deleteRefresh: those race, letting two
 * concurrent refreshes both mint a new chain and defeating reuse-detection.
 */
export async function consumeRefresh (platform: PlatformDB, coreId: string, token: string): Promise<OAuthRefresh | null> {
  const entry = await platform.consumeAccessState(refreshKey(coreId, token));
  return entry == null ? null : (entry.value as OAuthRefresh);
}

// --- Reuse-detection consumed marker (short-lived shadow of a rotated refresh) --- //

/**
 * Record that a refresh token was just consumed (rotated). `expiresAt` should be
 * the SOONER of the consumed row's sliding + absolute expiry, so the marker lives
 * exactly as long as the token would have remained valid; past that, a replay is
 * indistinguishable from expired and correctly classified as such.
 */
export async function markRefreshConsumed (
  platform: PlatformDB, coreId: string, token: string, payload: OAuthRefreshUsed, expiresAt: number
): Promise<void> {
  await platform.setAccessState(refreshUsedKey(coreId, token), payload, expiresAt);
}

/**
 * Record that the rotation of a consumed refresh token completed: the marker
 * is rewritten `rotated` (same `consumedAt`, same expiry), so ending the
 * session it backed no longer turns it `revoked` (see `revokeRefreshByHash`).
 */
export async function markRefreshRotated (
  platform: PlatformDB, coreId: string, token: string, payload: OAuthRefreshUsed, expiresAt: number
): Promise<void> {
  await platform.setAccessState(refreshUsedKey(coreId, token), { ...payload, rotated: true }, expiresAt);
}

/**
 * Undo a consume whose rotation did not happen (a server-side failure after
 * the consume): the row is put back and the consumed marker removed, so the
 * client's retry is a plain refresh, not a reuse. Only while the marker is
 * still the one this rotation wrote (`consumedAt`): a token ended meanwhile
 * (its session deleted, revoked by the client, see `revokeRefreshByHash`)
 * stays ended, and so does one whose marker could not be written. Resolves
 * to whether the row was put back.
 */
export async function restoreConsumedRefresh (
  platform: PlatformDB, coreId: string, token: string, row: OAuthRefresh, consumedAt: number | null
): Promise<boolean> {
  const usedKey = refreshUsedKey(coreId, token);
  const stillOurs = async (): Promise<boolean> => {
    const marker = (await platform.getAccessState(usedKey))?.value as OAuthRefreshUsed | undefined;
    return marker != null && marker.revoked !== true && marker.rotated !== true && marker.consumedAt === consumedAt;
  };
  if (consumedAt == null || !(await stillOurs())) return false;
  await setRefresh(platform, coreId, token, row);
  // Ended between the check and the write: take the row back out.
  if (!(await stillOurs())) {
    await platform.consumeAccessState(refreshKey(coreId, token));
    return false;
  }
  await platform.deleteAccessState(usedKey);
  return true;
}

/**
 * End a refresh token on purpose, by the SHA-256 of the token (the form a
 * session's index row holds): the row is removed and a `revoked` marker takes
 * its place; a token consumed by a rotation still in flight (a bare marker)
 * has the marker turned `revoked`, so that rotation never puts the row back
 * and ends what it minted. A token whose rotation completed (a `rotated`
 * marker) is left as it is: it was replaced, not ended, and its replay stays
 * reuse evidence. Resolves to the removed row, or null when the token was not
 * live.
 */
export async function revokeRefreshByHash (
  platform: PlatformDB, coreId: string, tokenHash: string
): Promise<OAuthRefresh | null> {
  const usedKey = PREFIX_REFRESH_USED + coreId + '/' + tokenHash;
  const entry = await platform.consumeAccessState(PREFIX_REFRESH + coreId + '/' + tokenHash);
  if (entry != null) {
    const row = entry.value as OAuthRefresh;
    const marker: OAuthRefreshUsed = {
      clientId: row.clientId,
      userId: row.userId,
      ...(row.dataGrantAccessId != null ? { dataGrantAccessId: row.dataGrantAccessId } : {}),
      consumedAt: Date.now(),
      revoked: true,
    };
    await platform.setAccessState(usedKey, marker, Math.min(row.expiresAt, row.absoluteExpiresAt));
    return row;
  }
  const used = await platform.getAccessState(usedKey);
  const marker = used?.value as OAuthRefreshUsed | undefined;
  if (used != null && marker != null && marker.revoked !== true && marker.rotated !== true) {
    await platform.setAccessState(usedKey, { ...(used.value as OAuthRefreshUsed), revoked: true }, used.expiresAt);
  }
  return null;
}

/**
 * End every live refresh token of `clientId` in this core's keyspace (each as
 * `revokeRefreshByHash` does): the operator's purge of a client. Resolves to
 * the number of tokens ended.
 */
export async function revokeClientRefreshTokens (platform: PlatformDB, coreId: string, clientId: string): Promise<number> {
  const NS = 'access-state/';
  // Filter by core here, as in rekeyLegacyRefreshTokens (`_` in a core id).
  const self = PREFIX_REFRESH + coreId + '/';
  let ended = 0;
  for (const storeKey of await platform.listPlatformKvKeys(NS + PREFIX_REFRESH)) {
    const key = storeKey.slice(NS.length);
    if (!key.startsWith(self)) continue;
    const entry = await platform.getAccessState(key); // null when expired (and dropped)
    if ((entry?.value as OAuthRefresh | undefined)?.clientId !== clientId) continue;
    if (await revokeRefreshByHash(platform, coreId, key.slice(self.length)) != null) ended++;
  }
  return ended;
}

/** `revokeRefreshByHash` for a token at hand. */
export async function revokeRefresh (platform: PlatformDB, coreId: string, token: string): Promise<OAuthRefresh | null> {
  return await revokeRefreshByHash(platform, coreId, hashSecret(token));
}

/**
 * The core whose keyspace holds a live refresh row for `token`, among
 * `coreIds`, with the row (non-consuming read), or null.
 */
export async function findRefreshCore (
  platform: PlatformDB, token: string, coreIds: string[]
): Promise<{ coreId: string; row: OAuthRefresh } | null> {
  for (const coreId of coreIds) {
    const row = await getRefresh(platform, coreId, token);
    if (row != null) return { coreId, row };
  }
  return null;
}

/** Non-consuming read of the consumed marker (repeat replays must each re-detect). */
export async function getRefreshConsumed (platform: PlatformDB, coreId: string, token: string): Promise<OAuthRefreshUsed | null> {
  const entry = await platform.getAccessState(refreshUsedKey(coreId, token));
  return entry == null ? null : (entry.value as OAuthRefreshUsed);
}

/**
 * DPoP jti single-use marker (RFC 9449 §11.1 replay prevention). Atomic
 * first-writer-wins: returns true when THIS call recorded the jti,
 * false when it was already seen: two concurrent identical proofs
 * yield exactly one true. TTL covers the proof's iat acceptance window;
 * past it the iat check rejects the replay anyway. Swept with the rest
 * of the access-state keyspace.
 */
export async function markDPoPJtiUsed (
  platform: PlatformDB, jkt: string, jti: string, expiresAt: number
): Promise<boolean> {
  if (!isStorableMarkerPart(jkt) || !isStorableMarkerPart(jti)) return false;
  return platform.setAccessStateIfAbsent(PREFIX_DPOP_JTI + jkt + '/' + jti, 1, expiresAt);
}

/**
 * A jti comes from inside a signed JWT, which the request-level input checks do
 * not decode: one holding a lone UTF-16 surrogate is never recorded, as the
 * platform store does not find such a key again (a replay would pass). Its
 * proof or assertion is answered as already used.
 */
function isStorableMarkerPart (part: string): boolean {
  return typeof part === 'string' && !loneSurrogates.hasLoneSurrogate(part);
}

/**
 * `private_key_jwt` client-assertion jti single-use marker (RFC 7523
 * replay prevention). Atomic first-writer-wins: returns true when THIS
 * call recorded the (clientId, jti), false when it was already seen: two
 * concurrent identical assertions yield exactly one true. TTL is as long
 * as the assertion is accepted (its `exp` plus the clock-skew tolerance);
 * past that the exp check rejects the replay anyway. Namespaced by clientId so two clients cannot
 * collide (and one cannot burn another's jti). Swept with the rest of the
 * access-state keyspace.
 */
export async function markClientAssertionJtiUsed (
  platform: PlatformDB, clientId: string, jti: string, expiresAt: number
): Promise<boolean> {
  if (!isStorableMarkerPart(clientId) || !isStorableMarkerPart(jti)) return false;
  return platform.setAccessStateIfAbsent(PREFIX_CASSERT_JTI + clientId + '/' + jti, 1, expiresAt);
}

/**
 * OpenID Connect nonce single-use marker: one id_token per (client, nonce).
 * Atomic first-writer-wins, burnt when the id_token is issued; the nonce is
 * hashed (it is client-chosen, up to 512 characters). Swept with the rest of
 * the access-state keyspace.
 */
export async function markNonceUsed (
  platform: PlatformDB, clientId: string, nonce: string, expiresAt: number
): Promise<boolean> {
  return platform.setAccessStateIfAbsent(nonceKey(clientId, nonce), 1, expiresAt);
}

/** Whether an id_token was already issued with this nonce for this client. */
export async function isNonceUsed (platform: PlatformDB, clientId: string, nonce: string): Promise<boolean> {
  return (await platform.getAccessState(nonceKey(clientId, nonce))) != null;
}

function nonceKey (clientId: string, nonce: string): string {
  return PREFIX_OIDC_NONCE + clientId + '/' + hashSecret(nonce);
}

/**
 * Launch single-use marker: one consent per verified launch (its `burnId`),
 * whatever the client and the core. Atomic first-writer-wins: true when THIS
 * call burnt it, false when it was burnt already (two concurrent consents of
 * one launch yield exactly one true). The id is hashed; the row lives until
 * the launch's own expiry (at most a day, by the extension contract). Its own
 * keyspace: a launch can never burn a client assertion's `jti` nor the
 * reverse. Swept with the rest of the access-state keyspace.
 */
export async function markLaunchUsed (
  platform: PlatformDB, burnId: string, expiresAt: number
): Promise<boolean> {
  return platform.setAccessStateIfAbsent(PREFIX_LAUNCH_USED + hashSecret(burnId), 1, expiresAt);
}

/** Whether a consent was already made with this launch. */
export async function isLaunchUsed (platform: PlatformDB, burnId: string): Promise<boolean> {
  return (await platform.getAccessState(PREFIX_LAUNCH_USED + hashSecret(burnId))) != null;
}

// --- DPoP key revoke tombstones (indefinite, cluster-wide) --- //
//
// An operator can revoke a specific DPoP key thumbprint (jkt), e.g. a leaked
// device key, so every access bound to that key stops working cluster-wide,
// even before its token expires. The tombstone is written to PlatformDB (the
// only cross-core mechanism the independent-cores design allows) and read
// locally by each core (per-core cached, see revokedKeysCache.ts).
//
// Semantics are PRESENCE (blocklist), NOT the token-EPOCH used for client
// revoke: a clientId is a re-assignable name (re-registration is a fresh trust
// decision whose new tokens must live), but a jkt IS the key itself. There is
// no legitimate "re-register the same key": legitimate rotation means a NEW
// key. So any token bound to a tombstoned jkt is dead regardless of when it was
// minted; a refresh-rotation after the revoke that re-mints on the same key is
// still refused (an epoch check would have honoured it: a fail-open we avoid).
// The stored `revokedAt` is used only for CLI display and the age-based prune.

/**
 * Tombstone a DPoP key thumbprint. Throws on a malformed jkt so an operator
 * typo can't silently write a tombstone that protects nothing.
 */
export async function revokeDpopKey (platform: PlatformDB, jkt: string): Promise<void> {
  if (typeof jkt !== 'string' || !JKT_RE.test(jkt)) {
    throw new Error('revokeDpopKey: jkt must be a 43-char base64url RFC 7638 thumbprint');
  }
  await platform.setPlatformKv(PREFIX_DPOP_JKT_REVOKED + jkt, JSON.stringify({ revokedAt: Date.now() }));
}

/** Remove a DPoP key tombstone: operator recovery from a mistaken revoke. */
export async function unrevokeDpopKey (platform: PlatformDB, jkt: string): Promise<void> {
  if (typeof jkt !== 'string' || !JKT_RE.test(jkt)) {
    throw new Error('unrevokeDpopKey: jkt must be a 43-char base64url RFC 7638 thumbprint');
  }
  await platform.deletePlatformKv(PREFIX_DPOP_JKT_REVOKED + jkt);
}

/** The revoke epoch (ms) for a jkt, or null if it carries no tombstone. */
export async function getDpopKeyRevokedAt (platform: PlatformDB, jkt: string): Promise<number | null> {
  if (typeof jkt !== 'string' || jkt.length === 0) return null;
  const raw = await platform.getPlatformKv(PREFIX_DPOP_JKT_REVOKED + jkt);
  if (raw == null) return null;
  try { const at = Number(JSON.parse(raw).revokedAt); return Number.isFinite(at) ? at : 0; } catch { return 0; }
}

/** True when the jkt carries a revoke tombstone (presence: the enforcement test). */
export async function isDpopKeyRevoked (platform: PlatformDB, jkt: string): Promise<boolean> {
  return (await getDpopKeyRevokedAt(platform, jkt)) != null;
}

/** All tombstoned key thumbprints with their revoke epochs (the per-core cache loads this). */
export async function listRevokedDpopKeys (platform: PlatformDB): Promise<Array<{ jkt: string; revokedAt: number }>> {
  const out: Array<{ jkt: string; revokedAt: number }> = [];
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_DPOP_JKT_REVOKED)) {
    const jkt = key.slice(PREFIX_DPOP_JKT_REVOKED.length);
    let revokedAt = 0;
    try { revokedAt = Number(JSON.parse(value).revokedAt) || 0; } catch { revokedAt = 0; }
    out.push({ jkt, revokedAt });
  }
  return out;
}

/**
 * Drop key tombstones older than `maxAgeMs`. Past the max token lifetime every
 * credential the revoke could have killed is already expired, so the marker's
 * job is done. Optional housekeeping; the set is tiny. Returns the count pruned.
 */
export async function pruneRevokedDpopKeys (platform: PlatformDB, maxAgeMs: number, now: number = Date.now()): Promise<number> {
  let pruned = 0;
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_DPOP_JKT_REVOKED)) {
    let revokedAt = NaN;
    try { revokedAt = Number(JSON.parse(value).revokedAt); } catch { revokedAt = NaN; }
    // A corrupt/unparseable tombstone is ENFORCED as revoked (fail-closed:
    // getDpopKeyRevokedAt → 0, still non-null). Keep it here too: only prune
    // rows with a real, aged epoch. Parsing a bad value to 0 would make
    // `now - 0 > maxAgeMs` always true and silently un-revoke the key.
    if (Number.isFinite(revokedAt) && revokedAt > 0 && now - revokedAt > maxAgeMs) {
      await platform.deletePlatformKv(key); pruned++;
    }
  }
  return pruned;
}

// --- DPoP key inventory (advisory, cluster-wide, pruned) --- //
//
// A denormalized record of which key thumbprints an operator has seen bound for
// each client, so `bin/oauth-client.js list-keys` can show the operator a
// pick-list to revoke from. ADVISORY ONLY: revoke-by-jkt works without it, so
// writes are best-effort (fire-and-forget at the token endpoint) and reads
// never throw. Key: `dpop-jkt-seen/<clientId>/<jkt>` (jkt is a fixed 43-char
// base64url with no '/', so it parses back unambiguously even if a clientId
// contained a '/'). Bounded by the master sweep (pruneDpopKeysSeen).

/**
 * Upsert the seen-record for (clientId, jkt): stamp `lastSeenAt`, preserve the
 * original `firstSeenAt`. Advisory: silently no-ops on a malformed input
 * rather than throwing (it must never break issuance).
 */
export async function recordDpopKeySeen (platform: PlatformDB, clientId: string, jkt: string): Promise<void> {
  if (typeof clientId !== 'string' || clientId.length === 0 || typeof jkt !== 'string' || !JKT_RE.test(jkt)) return;
  const key = PREFIX_DPOP_JKT_SEEN + clientId + '/' + jkt;
  const now = Date.now();
  let firstSeenAt = now;
  const raw = await platform.getPlatformKv(key);
  if (raw != null) {
    try { const f = Number(JSON.parse(raw).firstSeenAt); if (Number.isFinite(f) && f > 0) firstSeenAt = f; } catch { /* keep now */ }
  }
  await platform.setPlatformKv(key, JSON.stringify({ firstSeenAt, lastSeenAt: now }));
}

/** All seen (clientId, jkt) records, optionally scoped to one client. */
export async function listDpopKeysSeen (
  platform: PlatformDB, clientId?: string
): Promise<Array<{ clientId: string; jkt: string; firstSeenAt: number; lastSeenAt: number }>> {
  const scan = clientId != null && clientId.length > 0
    ? PREFIX_DPOP_JKT_SEEN + clientId + '/'
    : PREFIX_DPOP_JKT_SEEN;
  const out: Array<{ clientId: string; jkt: string; firstSeenAt: number; lastSeenAt: number }> = [];
  for (const { key, value } of await platform.listPlatformKvEntries(scan)) {
    const rest = key.slice(PREFIX_DPOP_JKT_SEEN.length); // <clientId>/<jkt>
    if (rest.length < 45) continue; // at least 1-char clientId + '/' + 43-char jkt
    const jkt = rest.slice(-43);
    const cid = rest.slice(0, -44); // drop the '/' + 43-char jkt
    let firstSeenAt = 0; let lastSeenAt = 0;
    try { const o = JSON.parse(value); firstSeenAt = Number(o.firstSeenAt) || 0; lastSeenAt = Number(o.lastSeenAt) || 0; } catch { /* zeros */ }
    out.push({ clientId: cid, jkt, firstSeenAt, lastSeenAt });
  }
  return out;
}

/**
 * Drop seen-records not touched within `maxAgeMs`: past the max token lifetime
 * a key with no recent issuance has no live tokens, so its inventory row is
 * stale. Keeps the (per-session-key) set bounded over the cluster's life.
 * Returns the count pruned.
 */
export async function pruneDpopKeysSeen (platform: PlatformDB, maxAgeMs: number, now: number = Date.now()): Promise<number> {
  let pruned = 0;
  for (const { key, value } of await platform.listPlatformKvEntries(PREFIX_DPOP_JKT_SEEN)) {
    let lastSeenAt = 0;
    try { lastSeenAt = Number(JSON.parse(value).lastSeenAt) || 0; } catch { lastSeenAt = 0; }
    if (now - lastSeenAt > maxAgeMs) { await platform.deletePlatformKv(key); pruned++; }
  }
  return pruned;
}

// --- Legacy refresh-token re-key (master boot) --- //

/**
 * Move this core's pre-hash refresh rows (`oauth-refresh/<coreId>/<token>`,
 * `oauth-refresh-used/<coreId>/<token>`) to their hashed keys, same value and
 * expiry, and delete the raw keys. Only rows of `coreId` are touched: each
 * core migrates its own chains when it upgrades, so a rolling multi-core
 * upgrade never moves a row an older core still reads. Idempotent.
 * Returns the number of rows moved.
 */
export async function rekeyLegacyRefreshTokens (platform: PlatformDB, coreId: string): Promise<number> {
  const NS = 'access-state/';
  let moved = 0;
  for (const [legacyPrefix, hashedKey] of [
    [LEGACY_PREFIX_REFRESH, refreshKey],
    [LEGACY_PREFIX_REFRESH_USED, refreshUsedKey],
  ] as const) {
    // List the whole legacy prefix and filter by core here: a core id may
    // contain `_`, which the engine's prefix listing rejects as a wildcard.
    const self = legacyPrefix + coreId + '/';
    const storeKeys = await platform.listPlatformKvKeys(NS + legacyPrefix);
    for (const storeKey of storeKeys) {
      const key = storeKey.slice(NS.length);
      if (!key.startsWith(self)) continue;
      const token = key.slice(self.length);
      if (token === '') continue;
      const entry = await platform.getAccessState(key); // null when expired (and dropped)
      if (entry != null) {
        await platform.setAccessState(hashedKey(coreId, token), entry.value, entry.expiresAt);
        moved++;
      }
      await platform.deleteAccessState(key);
    }
  }
  return moved;
}

/**
 * Drop the `username` field that rows written before it was removed still
 * carry, from this core's refresh rows and consumed markers (`oauth-rt/`,
 * `oauth-rt-used/`), keeping value and expiry otherwise. Code rows (≤10 min)
 * are left to expire. MUST run before workers serve `/oauth2/token`: a
 * rewrite racing a rotation would resurrect the just-consumed row.
 * Idempotent. Returns the number of rows rewritten.
 */
export async function scrubUsernameFromRows (platform: PlatformDB, coreId: string): Promise<number> {
  const NS = 'access-state/';
  let scrubbed = 0;
  for (const prefix of [PREFIX_REFRESH, PREFIX_REFRESH_USED]) {
    // Filter by core here, as in rekeyLegacyRefreshTokens (`_` in a core id).
    const self = prefix + coreId + '/';
    const storeKeys = await platform.listPlatformKvKeys(NS + prefix);
    for (const storeKey of storeKeys) {
      const key = storeKey.slice(NS.length);
      if (!key.startsWith(self)) continue;
      const entry = await platform.getAccessState(key); // null when expired (and dropped)
      const value = entry?.value as Record<string, unknown> | undefined;
      if (entry == null || value == null || typeof value !== 'object' || !('username' in value)) continue;
      const { username: _dropped, ...rest } = value;
      await platform.setAccessState(key, rest, entry.expiresAt);
      scrubbed++;
    }
  }
  return scrubbed;
}

// --- Key helpers (owned here, NOT in the engine) --- //

/** SHA-256 hex of a high-entropy secret, the only form used in a key. */
export function hashSecret (secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

function codeKey (code: string): string {
  return PREFIX_CODE + hashSecret(code);
}

function refreshKey (coreId: string, token: string): string {
  return PREFIX_REFRESH + coreId + '/' + hashSecret(token);
}

function refreshUsedKey (coreId: string, token: string): string {
  return PREFIX_REFRESH_USED + coreId + '/' + hashSecret(token);
}
