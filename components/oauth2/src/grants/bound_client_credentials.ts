/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `grant_type=client_credentials` for a registry client bound to one
 * account (`accountBinding`).
 *
 * Such a client serves the account the operator bound it to (`bind`; the
 * binding, its own platform key; a binding a first consent wrote before that
 * rule is honoured as it is). With its key (`private_key_jwt`) and no user
 * present, it obtains a session under that account's live registry grant:
 * what the grant holds, or less by `scope` (the installed grammar), issued
 * for the client's one resource server (audience-bound: refused at the data
 * API, usable through that resource server's token exchange), for five
 * minutes at most. The session hangs on the grant (`dataGrantId`) like every
 * registry session, so everything that ends or narrows the grant ends or
 * narrows it. One session per scope, answered again while it has more than
 * a minute left (then a new one, the old one living out its expiry); at most
 * `MAX_BOUND_SESSIONS` scopes with a live session per grant. No refresh
 * token, no id_token, no apiEndpoint.
 *
 * Checks, in order (nothing is written before the session): the client's
 * authentication (the assertion only), its role and status (at the leader
 * when it was ever revoked), the request shape, the binding (none:
 * `invalid_grant`), the bound account on this core (another core: 421
 * `wrong_core` with its URL when known, else `invalid_grant`), its
 * suspension, the live grant (none, deleted, expired, or made before the
 * client's revoke epoch or its current registration: `invalid_grant`), audience-bound sessions on this
 * core (else `unauthorized_client`), the scope (`invalid_scope`), the
 * response parts (hooks), then the session, its index row, the audit and the
 * answer. Every refusal after authentication is audited (syslog only).
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ExtPermission } from '../extension.ts';
import type { OAuthClient, ClientBinding } from '../storage.ts';
import * as storage from '../storage.ts';
import { audit } from '../audit.ts';
import { isRegistryClient, clientUnavailable } from '../clientRegistry.ts';
import { issuerFromConfig } from '../issuer.ts';
import { prepareRegistryResponse } from '../responseHooks.ts';
import type { RegistryResponseParts } from '../responseHooks.ts';
import { sameResource, withinResourceCap } from '../resourceIndicator.ts';
import { clientLifetimes } from '../clientLifetimes.ts';
import { audienceBoundSessions } from '../audienceBinding.ts';
import { resolveRequestedScope, CORE_SCOPE_TOKENS } from '../scopeGrammar.ts';
import { indexSession } from '../sessionIndex.ts';
import { logServerError } from '../serverLog.ts';
import { authenticateExchangeCaller, UNAUTHENTICATED } from './exchangeCaller.ts';
import type { UsernameResolver } from './authorization_code.ts';

/** Longest lifetime of a session of this grant, in seconds. */
export const MAX_BOUND_SESSION_TTL = 300;
/** A live session with more than this left (ms) is answered again for the same scope. */
export const BOUND_SESSION_REUSE_MIN_MS = 60_000;
/** Scopes with a live session one grant may back through this grant type. */
export const MAX_BOUND_SESSIONS = 16;

/** The bound account's live registry grant for the client, as its home core reads it. */
export type BoundGrant = {
  /** The grant's base id. */
  grantId: string;
  username: string;
  /** Seconds. */
  created: number;
  /** Its stream and feature permissions, as stored. */
  permissions: ExtPermission[];
  /** The id the client sees for the user (stable id, or the grant's alias). */
  subject: string;
  aliased: boolean;
  grantState?: unknown;
  /**
   * The version of the grant this view was read at (opaque: its permissions
   * and expiry). The session is minted only while the grant is still at it.
   */
  version: string;
};

/** The live registry grant of (client, account) on this core, or null (none, deleted, expired). */
export type ReadBoundGrant = (params: { userId: string; username: string; clientId: string }) => Promise<BoundGrant | null>;

/**
 * What a session of `grant` holds for `requested` (the tree-aware meet the
 * refresh of a session uses); `hasReach` is false when no stream is left
 * above `none`.
 */
export type MeetWithGrant = (params: {
  userId: string; grant: BoundGrant; requested: ExtPermission[];
}) => Promise<{ permissions: ExtPermission[]; hasReach: boolean }>;

/**
 * Find or mint the session of (grant, scope): a live one with more than
 * `reuseMinMs` left, created after `notBefore` and holding exactly
 * `permissions`, is answered again (its expiry unchanged); a current one with
 * less left runs to its own expiry beside a new one; an expired one, or one
 * of another epoch or other permissions, is deleted. Throws with `code:
 * 'grant-inactive'` when the grant is gone or no longer at `grantVersion`
 * (before or right after the insert), `code: 'too-many-sessions'` when the
 * grant already backs `maxSessions` scopes with a live session of this grant
 * type (counted again after the insert).
 */
export type IssueBoundSession = (params: {
  userId: string;
  username: string;
  clientId: string;
  grantId: string;
  grantVersion: string;
  audience: string;
  grammarTokens: string[];
  /** What the scope asked (the session's chain, re-cut by a change of the grant). */
  chain: ExtPermission[];
  /** The session's permissions (without the session's own selfRevoke). */
  permissions: ExtPermission[];
  /** ms since epoch. */
  expiresAt: number;
  notBefore: number | null;
  reuseMinMs: number;
  maxSessions: number;
}) => Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }>;

/** The host's side of this grant (wired in the api-server). */
export type BoundClientCredentialsGlue = {
  readBoundGrant: ReadBoundGrant;
  meetWithGrant: MeetWithGrant;
  issueBoundSession: IssueBoundSession;
};

export type BoundClientCredentialsDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  glue: BoundClientCredentialsGlue;
  /** Canonical username of a user id on this core's local index, or null when absent. */
  resolveUsername: UsernameResolver;
  coreUrlFor?: (coreId: string) => string | null | Promise<string | null>;
  isAccountSuspended?: (userId: string) => Promise<boolean>;
  /** The issuer the token request is served by (a client assertion names it); absent: the configured issuer. */
  requestIssuer?: string;
  /** The client row the token route read (by default read mode) to choose this branch. */
  dispatchRow?: OAuthClient | null;
};

export type BoundClientCredentialsParams = {
  client_id?: unknown;
  client_secret?: unknown;
  basic?: { client_id: string; client_secret: string } | null;
  client_assertion?: unknown;
  client_assertion_type?: unknown;
  scope?: unknown;
  resource?: unknown;
  audience?: unknown;
};

type Refusal = { ok: false; status: number; error: string; description?: string; extra?: Record<string, unknown> };
type Outcome = { ok: true; body: Record<string, unknown> } | Refusal;

const FAILED = 'failed to issue the token';
const NO_GRANT = 'the bound account holds no live authorization of this client';

/** Whether a client row takes this grant type's bound branch. */
export function isBoundClient (client: OAuthClient | null | undefined): client is OAuthClient {
  return client != null && isRegistryClient(client) && client.accountBinding === true;
}

export async function handleBoundClientCredentials (deps: BoundClientCredentialsDeps, params: BoundClientCredentialsParams): Promise<Outcome> {
  // 1. Authentication: the client's assertion only (a bound client has no
  //    secret). An unauthenticated caller learns nothing, nothing is audited.
  const unauthenticated: Refusal = { ...UNAUTHENTICATED };
  if (typeof params.client_assertion !== 'string' || params.client_assertion === '') return unauthenticated;
  const authenticated = await authenticateExchangeCaller(deps, params);
  if (authenticated == null) return unauthenticated;
  const { clientId, atLeader, callerFromLeader } = authenticated;
  let client: OAuthClient = authenticated.caller;
  // Never the assertion nor a token.
  const refuse = async (reason: string, refusal: Refusal): Promise<Refusal> => {
    await audit('oauth.token.client_credentials_refused', { clientId, reason });
    return refusal;
  };
  const noGrant = (reason: string): Promise<Refusal> =>
    refuse(reason, { ok: false, status: 400, error: 'invalid_grant', description: NO_GRANT });

  // 2. Its role and status, on this core's copy and on the row the route read
  //    to choose this branch (a suspension or a withdrawn flag made a moment
  //    ago elsewhere is seen); a client ever revoked is decided on its row as
  //    the leader holds it (its flag, status and audience from here on).
  const entitlement = notEntitled(client, deps.config) ??
    (deps.dispatchRow != null && deps.dispatchRow.clientId === clientId ? notEntitled(deps.dispatchRow, deps.config) : null);
  if (entitlement != null) return await refuse('not-entitled', entitlement);
  // A platform store that does not answer throws to the route (503, retry).
  const notBefore = await storage.getRevokedAt(deps.platform, clientId);
  if (notBefore != null && !callerFromLeader) {
    const leader = await atLeader(client);
    if (leader.row == null) return unauthenticated;
    const current = notEntitled(leader.row, deps.config);
    if (current != null) return await refuse('not-entitled', current);
    client = leader.row;
  }
  // Exactly one (the registration rule, checked again in notEntitled).
  const audience = (client.allowedAudiences as string[])[0];

  // 3. The request: `resource` / `audience`, when given, name the client's
  //    one resource server.
  const shape = requestShapeRefusal(params, audience);
  if (shape != null) return await refuse('request-shape', shape);

  // 4. The binding (an unreadable one throws: server_error, never "unbound").
  const binding: ClientBinding | null = await storage.getClientBinding(deps.platform, clientId);
  if (binding == null) {
    return await refuse('no-binding', { ok: false, status: 400, error: 'invalid_grant', description: 'no account is bound to this client' });
  }
  const userId = binding.userId;

  // 5. The bound account on this core (the authority is this core's local
  //    index; the binding's core is a routing hint only).
  const username = await deps.resolveUsername(userId);
  if (username == null) {
    const coreId = String(deps.config.get('core:id') ?? 'single');
    // Bound on this core and unknown here: the account is gone (erased); the
    // binding stays until the operator releases it.
    if (binding.coreId === coreId) return await noGrant('account-unknown');
    const coreUrl = typeof deps.coreUrlFor === 'function' ? await deps.coreUrlFor(binding.coreId) : null;
    if (coreUrl == null) return await noGrant('wrong-core');
    return await refuse('wrong-core', { ok: false, status: 421, error: 'wrong_core', extra: { coreUrl } });
  }
  if (deps.isAccountSuspended != null && await deps.isAccountSuspended(userId)) return await noGrant('account-suspended');

  // 6. The live grant, made after the client's revoke epoch.
  let grant: BoundGrant | null;
  try {
    grant = await deps.glue.readBoundGrant({ userId, username, clientId });
  } catch (err: unknown) {
    logServerError('client_credentials: the bound grant could not be read', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  if (grant == null || storage.issuedBeforeClientRevoke(grant.created * 1000, notBefore) || madeBeforeRegistration(grant, client)) {
    return await noGrant('no-grant');
  }

  // 7. Audience-bound sessions: without them the session would open the data
  //    API directly, which this grant never gives.
  if (!audienceBoundSessions(deps.config)) {
    logServerError('client_credentials: client "' + clientId + '" is bound to an account, but oauth.audienceBoundSessions ' +
      'is false on this core: its client_credentials requests are refused', null);
    return await refuse('audience-binding-off', {
      ok: false, status: 400, error: 'unauthorized_client', description: 'this grant is not available on this server',
    });
  }

  // 8. The scope: absent, everything the grant holds; present, the grammar's
  //    parse met with the grant through the stream tree.
  const scope = typeof params.scope === 'string' ? params.scope : '';
  const tokens = scope.split(/\s+/).filter((t) => t !== '');
  let grammarTokens: string[] = [];
  let chain: ExtPermission[];
  if (tokens.length === 0) {
    chain = withoutDisplayNames(grant.permissions);
  } else {
    const core = tokens.filter((t) => CORE_SCOPE_TOKENS.includes(t));
    if (core.length > 0) {
      return await refuse('scope-refused', { ok: false, status: 400, error: 'invalid_scope', description: core.join(', ') + ' is not available on this grant' });
    }
    const resolved = resolveRequestedScope(client, tokens.join(' '));
    if (!resolved.ok) return await refuse('scope-refused', { ok: false, status: 400, error: 'invalid_scope', description: resolved.description });
    grammarTokens = resolved.grammarTokens;
    chain = withoutDisplayNames(resolved.offer.permissions);
  }
  let met: { permissions: ExtPermission[]; hasReach: boolean };
  try {
    met = await deps.glue.meetWithGrant({ userId, grant, requested: chain });
  } catch (err: unknown) {
    logServerError('client_credentials: permissions could not be computed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  if (!met.hasReach) {
    return await refuse('scope-refused', { ok: false, status: 400, error: 'invalid_scope', description: 'the requested scope and the account\'s authorization have no stream in common' });
  }

  // 9. The response parts (hooks included), before anything is written.
  const issuer = issuerFromConfig(deps.config);
  let parts: RegistryResponseParts;
  try {
    parts = await prepareRegistryResponse({
      client,
      grantType: 'client_credentials',
      issuer,
      config: deps.config,
      coreTokens: [],
      grammarTokens,
      permissions: met.permissions,
      subject: grant.subject,
      aliased: grant.aliased,
      grantState: grant.grantState,
      audience,
    });
  } catch (err: unknown) {
    logServerError('client_credentials: registry token response failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }

  // 10. The session (found or minted), its index row, the audit, the answer.
  const ttl = Math.min(clientLifetimes(deps.config, client).accessTokenTTL, MAX_BOUND_SESSION_TTL);
  let issued: { accessId: string; accessToken: string; expires: number; reused: boolean };
  try {
    issued = await deps.glue.issueBoundSession({
      userId,
      username,
      clientId,
      grantId: grant.grantId,
      grantVersion: grant.version,
      audience,
      grammarTokens,
      chain,
      permissions: met.permissions,
      expiresAt: Date.now() + ttl * 1000,
      notBefore,
      reuseMinMs: BOUND_SESSION_REUSE_MIN_MS,
      maxSessions: MAX_BOUND_SESSIONS,
    });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'grant-inactive') return await noGrant('no-grant');
    if (code === 'too-many-sessions') {
      return await refuse('too-many-sessions', { ok: false, status: 400, error: 'invalid_request', description: 'too many sessions for this client' });
    }
    logServerError('client_credentials: session failed', err);
    return { ok: false, status: 500, error: 'server_error', description: FAILED };
  }
  // Written at every issuance: its lifetime follows the session's.
  await indexSession(deps.platform, issued.accessToken, {
    userId,
    accessId: issued.accessId,
    clientId,
    coreId: String(deps.config.get('core:id') ?? 'single'),
    expiresAt: issued.expires * 1000,
    dataGrantAccessId: grant.grantId,
    coreTokens: [],
    grammarTokens,
    audience,
  });
  await audit('oauth.token.issued.client_credentials', {
    clientId,
    userId,
    accessId: issued.accessId,
    dataGrantAccessId: grant.grantId,
    grantedScope: parts.scopeTokens,
    bound: true,
    reused: issued.reused,
  });
  // Core members last: a static extra cannot replace them.
  return {
    ok: true,
    body: {
      ...parts.extra,
      access_token: issued.accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor(issued.expires - Date.now() / 1000)),
      scope: parts.scopeTokens.join(' '),
    },
  };
}

/**
 * Whether the grant was given before the client row's current registration
 * (`registeredAt`, set when the operator registers the id; kept by updates):
 * a grant given to an earlier registration of the same id never serves this
 * one, even once that registration's revoke tombstone is pruned or when the
 * operator binds the account (`bind`) without a new consent. The revoke clock
 * margin covers the registering host's clock. A row without `registeredAt`
 * relies on the revoke epoch alone.
 */
function madeBeforeRegistration (grant: BoundGrant, client: OAuthClient): boolean {
  const registeredAt = client.registeredAt;
  if (typeof registeredAt !== 'number' || !Number.isFinite(registeredAt)) return false;
  return grant.created * 1000 + storage.REVOKE_CLOCK_MARGIN_MS < registeredAt;
}

/** Why `client` may not use this grant (its role, its status), or null. */
function notEntitled (client: OAuthClient, config: { get (key: string): unknown }): Refusal | null {
  if (!isBoundClient(client) || !(client.grantTypes ?? []).includes('client_credentials') ||
      !Array.isArray(client.allowedAudiences) || client.allowedAudiences.length !== 1 || typeof client.allowedAudiences[0] !== 'string') {
    return { ok: false, status: 400, error: 'unauthorized_client', description: 'client is not registered for client_credentials grant' };
  }
  const unavailable = clientUnavailable(client, config);
  if (unavailable != null) return { ok: false, status: 400, error: 'unauthorized_client', description: unavailable.description };
  return null;
}

/** The request parameters this branch accepts, or the refusal. */
function requestShapeRefusal (params: BoundClientCredentialsParams, audience: string): Refusal | null {
  if (params.scope != null && typeof params.scope !== 'string') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'scope must be a string' };
  }
  for (const value of [params.resource, params.audience]) {
    if (value == null || value === '') continue;
    if (Array.isArray(value)) return { ok: false, status: 400, error: 'invalid_target', description: 'one resource per request' };
    if (typeof value !== 'string') return { ok: false, status: 400, error: 'invalid_request', description: 'resource and audience must be strings' };
    if (!withinResourceCap(value, [audience]) || !sameResource(value, audience)) {
      return { ok: false, status: 400, error: 'invalid_target', description: 'the requested resource is not the one this client is registered for' };
    }
  }
  return null;
}

/** Stream and feature entries only (no display name: a consent never creates a stream). */
function withoutDisplayNames (permissions: ExtPermission[]): ExtPermission[] {
  const out: ExtPermission[] = [];
  for (const p of permissions ?? []) {
    if (typeof p?.streamId === 'string' && typeof p.level === 'string') out.push({ streamId: p.streamId, level: p.level });
    else if (typeof p?.feature === 'string' && typeof p.setting === 'string') out.push({ feature: p.feature, setting: p.setting });
  }
  return out;
}
