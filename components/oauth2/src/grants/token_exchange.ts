/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`
 * (RFC 8693), for resource servers in front of a core.
 *
 * A resource server (a confidential registry client registered with
 * `canExchange`) presents the access token a user's client sent it, issued
 * for one of the audiences the resource server is registered for, and gets a
 * derived session of the same user: a session of the same grant, with the
 * subject session's permissions, alias and expiry at most, named after the
 * resource server, no refresh token. One derived session per subject session
 * and resource server: a repeated exchange answers the same token.
 *
 * Checks, in order (nothing is consumed; a refusal leaves the subject token
 * as it was): client authentication (401, uniform), the caller's role and
 * status, the request shape, the subject's index row (unknown, derived or
 * audience-less: `invalid_grant`), the subject's audience against the
 * caller's list (`invalid_target`), the optional `subject_token_resource`
 * against that audience (`invalid_target`), the home core (another core:
 * 421 `wrong_core`, or `invalid_grant` when no core URL lookup is wired),
 * then on the home core the subject session, the account a per-user
 * audience names, the subject's client (`invalid_grant`) and the lifetime
 * left (`invalid_grant` under two seconds).
 *
 * Deliberate departure from RFC 8693 § 2.2.2: an unusable subject token is
 * `invalid_grant`, not `invalid_request`, so a resource server can tell "the
 * user's authorization is gone" from "the request is malformed".
 *
 * A second subject token type, a shared access token
 * (`urn:pryv:params:oauth:token-type:access`), has its own branch
 * (access_exchange.ts), chosen after the caller is authenticated; this one
 * is unchanged by it.
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ExtPermission } from '../extension.ts';
import type { OAuthClient, OAuthSessionIndex } from '../storage.ts';
import * as storage from '../storage.ts';
import { audit } from '../audit.ts';
import { getClient, isRegistryClient, clientUnavailable } from '../clientRegistry.ts';
import { issuerFromConfig } from '../issuer.ts';
import { prepareRegistryResponse } from '../responseHooks.ts';
import type { RegistryResponseParts } from '../responseHooks.ts';
import { isValidResource, matchAudience, sameResource, withinResourceCap } from '../resourceIndicator.ts';
import { USERNAME_PLACEHOLDER } from '../audienceTemplate.ts';
import type { PlatformRoutedLabel } from '../audienceAccount.ts';
import { AUDIENCE_ACCOUNT_MISMATCH, labelNamesAccount } from '../audienceAccount.ts';
import { clientLifetimes } from '../clientLifetimes.ts';
import { indexSession } from '../sessionIndex.ts';
import { logServerError } from '../serverLog.ts';
import { authenticateExchangeCaller, UNAUTHENTICATED, ACCESS_TOKEN_TYPE } from './exchangeCaller.ts';
import { handleAccessExchange, ACCESS_SUBJECT_TOKEN_TYPE } from './access_exchange.ts';
import type { AccessExchangeDeps } from './access_exchange.ts';

export { TOKEN_EXCHANGE, ACCESS_TOKEN_TYPE } from './exchangeCaller.ts';

/** Shortest derived lifetime issued, in milliseconds (`expires_in` is at least 1). */
const MIN_DERIVED_LIFETIME_MS = 2000;

/** The subject session as the home core sees it; null when not live. */
export type SubjectSession = {
  username: string;
  /** Seconds. */
  created: number;
  /** Seconds. */
  expires: number;
  /** What the session row stores, without its selfRevoke override (the scope echo input). */
  permissions: ExtPermission[];
  /** The id the client sees for the user (stable id, or the grant's alias). */
  subject: string;
  aliased: boolean;
  grantState?: unknown;
  /** The account's API base URL, no credential in it (the alias when aliased). */
  apiBase: string;
  /** The account's address aliases (a per-user audience may name one). */
  addressAliases?: string[];
  /**
   * The account's former usernames it still holds (from the home core's users
   * index): an authorization made at a former address keeps exchanging.
   */
  formerUsernames?: string[];
  /** The launch context the subject session records (handed to the hooks; the derived session copies it). */
  launch?: { context: unknown; reach?: { id: string } };
  /** A session obtained by exchanging a shared access: exchanged only while its client holds the role. */
  accessExchange?: boolean;
};

export type ReadSubjectSession = (params: {
  userId: string; accessId: string; clientId: string; dataGrantAccessId?: string;
}) => Promise<SubjectSession | null>;

/**
 * Find or mint the derived session of (subject session, resource server) on
 * this core: a live one, created after `notBefore`, is reused; an expired one,
 * or one created at or before `notBefore`, is deleted and replaced. Throws an
 * error with `code: 'subject-inactive'` when the subject session is gone
 * meanwhile (a derived session minted meanwhile is deleted again).
 */
export type IssueDerivedSession = (params: {
  userId: string;
  username: string;
  /** The resource server. */
  clientId: string;
  subjectAccessId: string;
  subjectClientId: string;
  /** Upper bound of the derived expiry (ms since epoch). */
  expiresAt: number;
  /**
   * The resource server's revoke epoch (ms), or null: a derived session
   * created at or before it is not reused (it is deleted and a new one minted).
   */
  notBefore: number | null;
}) => Promise<{ accessId: string; accessToken: string; expires: number; reused: boolean }>;

export type TokenExchangeDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  /** A session token as subject (today's path); absent: that path answers `server_error`. */
  readSubjectSession?: ReadSubjectSession;
  issueDerivedSession?: IssueDerivedSession;
  /** A shared access token as subject; absent: that path answers `server_error`. */
  accessExchange?: Pick<AccessExchangeDeps, 'resolveSubjectAccount' | 'readSubjectAccess' | 'meetWithSubject' | 'issueAccessSession'>;
  /** Public URL of a core, for the wrong-core answer; null when it has no usable one (left out of the answer). */
  coreUrlFor?: (coreId: string) => string | null | Promise<string | null>;
  /** The host labels the platform answers itself; absent: none is. */
  isPlatformRoutedLabel?: PlatformRoutedLabel;
  /**
   * The issuer the token request is served by, which a client assertion
   * names (a per-user one on an account's host); absent: the configured
   * issuer. The exchange itself keeps the configured issuer.
   */
  requestIssuer?: string;
  /** A suspended account's session is not exchanged. */
  isAccountSuspended?: (userId: string) => Promise<boolean>;
};

export type TokenExchangeParams = {
  client_id?: unknown;
  client_secret?: unknown;
  basic?: { client_id: string; client_secret: string } | null;
  client_assertion?: unknown;
  client_assertion_type?: unknown;
  subject_token?: unknown;
  subject_token_type?: unknown;
  requested_token_type?: unknown;
  actor_token?: unknown;
  actor_token_type?: unknown;
  scope?: unknown;
  resource?: unknown;
  audience?: unknown;
  /** Where the resource server received the subject token (optional, see step 5b). */
  subject_token_resource?: unknown;
};

type Refusal = { ok: false; status: number; error: string; description?: string; extra?: Record<string, unknown> };
type Outcome = { ok: true; body: Record<string, unknown> } | Refusal;

const NOT_ACTIVE = 'subject token is not active';
const CLIENT_NOT_AVAILABLE = 'the subject token\'s client is not available';

export async function handleTokenExchange (deps: TokenExchangeDeps, params: TokenExchangeParams): Promise<Outcome> {
  // 1. Client authentication, before anything else: an unauthenticated
  //    caller learns nothing, and nothing is audited for it.
  // The client rows and the subject's index row are read from this core's own
  // copy of the platform data (`localHit`: a row not found there is confirmed
  // at the leader). What a lagging copy could let through, for at most the
  // replication delay (bounded by `localReadFreshnessMs`): a change of the
  // caller's role or allowed audiences, or of the subject client's role, made
  // at the leader and not yet seen here; a session derived meanwhile lasts
  // until its expiry (a suspension, by contrast, ends it at its next request:
  // the data API checks both clients' status). A revoke does not wait: both
  // revoke epochs are read at the leader before anything is minted (step 6),
  // and a caller ever revoked is decided on its row as the leader holds it.
  const unauthenticated: Refusal = { ...UNAUTHENTICATED };
  const authenticated = await authenticateExchangeCaller(deps, params);
  if (authenticated == null) return unauthenticated;
  const { clientId, atLeader, callerFromLeader } = authenticated;
  let caller: OAuthClient = authenticated.caller;

  // A shared access token as subject: its own branch, chosen once the caller
  // is known (the subject token type of today's path is checked unchanged in
  // step 3 below).
  if (params.subject_token_type === ACCESS_SUBJECT_TOKEN_TYPE) {
    if (deps.accessExchange == null) {
      return { ok: false, status: 500, error: 'server_error', description: 'access exchange is not wired on this deployment' };
    }
    return await handleAccessExchange({
      config: deps.config,
      platform: deps.platform,
      ...deps.accessExchange,
      ...(deps.coreUrlFor != null ? { coreUrlFor: deps.coreUrlFor } : {}),
      ...(deps.isPlatformRoutedLabel != null ? { isPlatformRoutedLabel: deps.isPlatformRoutedLabel } : {}),
      ...(deps.isAccountSuspended != null ? { isAccountSuspended: deps.isAccountSuspended } : {}),
    }, params, authenticated);
  }
  if (deps.readSubjectSession == null || deps.issueDerivedSession == null) {
    return { ok: false, status: 500, error: 'server_error', description: 'token exchange is not wired on this deployment' };
  }
  const { readSubjectSession, issueDerivedSession } = deps;

  const refuse = async (reason: string, refusal: Refusal): Promise<Refusal> => {
    await audit('oauth.token.exchange_refused', { clientId, reason });
    return refusal;
  };

  // 2. The caller's role, and its status (not its regions: they say where its
  //    users are served, not where it may exchange, as for introspection).
  const entitlement = notEntitled(caller);
  if (entitlement != null) return await refuse('not-entitled', entitlement);

  // 3. The request.
  const issuer = issuerFromConfig(deps.config);
  const shape = requestShapeRefusal(params, issuer, caller.allowedAudiences ?? []);
  if (shape != null) return await refuse('request-shape', shape);
  const subjectToken = params.subject_token as string;

  // 4. The subject's index row: where it lives, whose it is, its audience.
  //    Read locally: the fields copied into the derived row (`userId`,
  //    `accessId`, `dataGrantAccessId`, `grammarTokens`) and the audience
  //    never change on an index row, and a session ended since is found by the
  //    home core's own re-read (step 6).
  const row: OAuthSessionIndex | null = await storage.getSessionIndex(deps.platform, subjectToken, 'localHit');
  // A derived token is never a subject (no chaining); a token issued for no
  // resource server is not exchangeable (and is usable at the API as is).
  if (row == null || row.exchange != null || row.audience == null) {
    return await refuse('subject-inactive', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  }

  // 5. Confused deputy: the subject token must have been issued for one of
  //    the audiences this resource server is registered for (an exact one, or
  //    an address its per-user audience names). Checked before the home core
  //    is named: the audience is on the cluster-wide index row, so a resource
  //    server the token was not issued for learns no core URL.
  const audience = row.audience;
  const audienceOf = (client: OAuthClient) => {
    const callerAudiences = client.allowedAudiences ?? [];
    return withinResourceCap(audience, callerAudiences) ? matchAudience(audience, callerAudiences) : null;
  };
  const foreignAudience: Refusal = {
    ok: false, status: 400, error: 'invalid_target', description: 'the subject token was issued for a resource this client is not registered for',
  };
  const matched = audienceOf(caller);
  if (matched == null) return await refuse('foreign-audience', foreignAudience);
  // 5b. Where the resource server received the subject token, when it says
  //     so: the token must have been issued for that resource (a token for
  //     one account's address presented at another's is not exchanged). Also
  //     before the home core is named.
  const presentedAt = params.subject_token_resource;
  if (typeof presentedAt === 'string' && presentedAt !== '' && !sameResource(audience, presentedAt)) {
    return await refuse('subject-resource-mismatch', {
      ok: false, status: 400, error: 'invalid_target', description: 'the subject token was not issued for the resource it was presented at',
    });
  }
  const coreId = String(deps.config.get('core:id') ?? 'single');
  if (row.coreId !== coreId) {
    if (typeof deps.coreUrlFor !== 'function') {
      return await refuse('wrong-core', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
    }
    const coreUrl = await deps.coreUrlFor(row.coreId);
    return await refuse('wrong-core', { ok: false, status: 421, error: 'wrong_core', extra: coreUrl != null ? { coreUrl } : {} });
  }

  // 6. The subject session on its home core, and the client it was issued to.
  let subject: SubjectSession | null;
  try {
    subject = await readSubjectSession({
      userId: row.userId,
      accessId: row.accessId,
      clientId: row.clientId,
      ...(row.dataGrantAccessId != null ? { dataGrantAccessId: row.dataGrantAccessId } : {}),
    });
  } catch (err: unknown) {
    logServerError('token exchange: subject session read failed', err);
    return { ok: false, status: 500, error: 'server_error', description: 'failed to issue the derived token' };
  }
  if (subject == null) return await refuse('subject-inactive', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  if (deps.isAccountSuspended != null && await deps.isAccountSuspended(row.userId)) {
    return await refuse('account-suspended', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  }
  // An address named by a per-user audience must be the subject account's
  // own (the consent checked it; this closes any row written otherwise).
  if (matched.label != null && !labelNamesAccount(matched.label, subject, deps.isPlatformRoutedLabel)) {
    return await refuse(AUDIENCE_ACCOUNT_MISMATCH, { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  }
  const subjectClient: OAuthClient | null = await getClient(deps.platform, row.clientId, 'localHit');
  // The scope echo and the derived permissions are the grant's: a registry
  // client's session only.
  if (subjectClient != null && !isRegistryClient(subjectClient)) {
    return await refuse('subject-inactive', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  }
  // The revoke epochs of the subject's client and of the caller gate the
  // mint: read at the leader (never from a lagging copy), both at once, and
  // only on a path about to mint.
  const [revokedAt, notBefore] = await Promise.all([
    storage.getRevokedAt(deps.platform, row.clientId),
    storage.getRevokedAt(deps.platform, clientId),
  ]);
  // A session from a shared-access exchange: its client must still hold the role.
  if (subjectClient == null || storage.issuedBeforeClientRevoke(subject.created * 1000, revokedAt) ||
      clientUnavailable(subjectClient, deps.config) != null ||
      (subject.accessExchange === true && subjectClient.canExchangeAccess !== true)) {
    return await refuse('subject-client-unavailable', { ok: false, status: 400, error: 'invalid_grant', description: CLIENT_NOT_AVAILABLE });
  }
  // A caller that was ever revoked: decided on its row as the leader holds it,
  // so a revoke this core's copy has not seen yet (the row deleted, or
  // registered again with other credentials, role or audiences) is applied
  // whatever the replication delay. Credentials that differ only by a rotation
  // not replicated here: the presented secret is checked against the leader's
  // row (refused only when it does not verify). From here on the leader's row
  // is the caller's: its role, its audiences and its lifetimes.
  if (notBefore != null && !callerFromLeader) {
    const leader = await atLeader(caller);
    if (leader.row == null) return unauthenticated;
    const current = leader.row;
    const currentEntitlement = notEntitled(current);
    if (currentEntitlement != null) return await refuse('not-entitled', currentEntitlement);
    const currentShape = requestShapeRefusal(params, issuer, current.allowedAudiences ?? []);
    if (currentShape != null) return await refuse('request-shape', currentShape);
    const currentMatch = audienceOf(current);
    if (currentMatch == null) return await refuse('foreign-audience', foreignAudience);
    if (currentMatch.label != null && !labelNamesAccount(currentMatch.label, subject, deps.isPlatformRoutedLabel)) {
      return await refuse(AUDIENCE_ACCOUNT_MISMATCH, { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
    }
    caller = current;
  }

  // 7. The lifetime first: never longer than the subject session, nor than
  //    the resource server's own access-token lifetime (a refusal here runs
  //    no hook). Then the response parts (hooks included), so a failing hook
  //    leaves no derived session behind; then the derived session (a live
  //    one found, or minted), its index row, the audit and the answer. The
  //    scope is the grammar's echo over the subject's permissions, without
  //    the core tokens (`offline_access`, `openid`): the derived token comes
  //    with no refresh token and no id_token.
  const now = Date.now();
  const expiresAt = Math.min(subject.expires * 1000, now + clientLifetimes(deps.config, caller).accessTokenTTL * 1000);
  if (expiresAt - now < MIN_DERIVED_LIFETIME_MS) {
    return await refuse('subject-inactive', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
  }
  const coreTokens: string[] = [];
  let parts: RegistryResponseParts;
  try {
    parts = await prepareRegistryResponse({
      client: subjectClient,
      actor: caller,
      grantType: 'token-exchange',
      issuer,
      config: deps.config,
      coreTokens,
      grammarTokens: row.grammarTokens ?? [],
      permissions: subject.permissions,
      subject: subject.subject,
      aliased: subject.aliased,
      grantState: subject.grantState,
      ...(subject.launch != null ? { launch: subject.launch } : {}),
    });
  } catch (err: unknown) {
    logServerError('token exchange: registry token response failed', err);
    return { ok: false, status: 500, error: 'server_error', description: 'failed to issue the derived token' };
  }

  // A derived session made before the resource server's revoke epoch
  // (`notBefore`, read in step 6: an id revoked and registered again keeps its
  // tombstone) is refused at the data API: it is replaced, never handed out
  // again.
  let issued: { accessId: string; accessToken: string; expires: number; reused: boolean };
  try {
    issued = await issueDerivedSession({
      userId: row.userId,
      username: subject.username,
      clientId,
      subjectAccessId: row.accessId,
      subjectClientId: row.clientId,
      expiresAt,
      notBefore,
    });
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === 'subject-inactive') {
      return await refuse('subject-inactive', { ok: false, status: 400, error: 'invalid_grant', description: NOT_ACTIVE });
    }
    logServerError('token exchange: derived session failed', err);
    return { ok: false, status: 500, error: 'server_error', description: 'failed to issue the derived token' };
  }
  const exchange = { subjectClientId: row.clientId, subjectAccessId: row.accessId };
  // Written at every exchange: its lifetime follows the derived session's.
  await indexSession(deps.platform, issued.accessToken, {
    userId: row.userId,
    accessId: issued.accessId,
    clientId,
    coreId,
    expiresAt: issued.expires * 1000,
    ...(row.dataGrantAccessId != null ? { dataGrantAccessId: row.dataGrantAccessId } : {}),
    // Introspection answers the same scope as the exchange did.
    coreTokens,
    grammarTokens: row.grammarTokens ?? [],
    exchange,
  });
  await audit('oauth.token.exchanged', {
    clientId,
    userId: row.userId,
    accessId: issued.accessId,
    ...(row.dataGrantAccessId != null ? { dataGrantAccessId: row.dataGrantAccessId } : {}),
    ...exchange,
    reused: issued.reused,
    grantedScope: parts.scopeTokens,
  });
  // Core members last: a static extra cannot replace them.
  return {
    ok: true,
    body: {
      ...parts.extra,
      access_token: issued.accessToken,
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor(issued.expires - Date.now() / 1000)),
      scope: parts.scopeTokens.join(' '),
      api_base: subject.apiBase,
    },
  };
}

/** Why `client` may not exchange (its role, its status), or null. */
function notEntitled (client: OAuthClient): Refusal | null {
  if (!isRegistryClient(client) || client.canExchange !== true) {
    return { ok: false, status: 400, error: 'unauthorized_client', description: 'client is not registered for token exchange' };
  }
  const unavailable = clientUnavailable(client, null);
  if (unavailable != null) return { ok: false, status: 400, error: 'unauthorized_client', description: unavailable.description };
  return null;
}

/** The request parameters (RFC 8693 § 2.1) this server accepts, or the refusal. */
function requestShapeRefusal (params: TokenExchangeParams, issuer: string, callerAudiences: readonly string[]): Refusal | null {
  if (params.actor_token != null || params.actor_token_type != null) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'actor tokens are not supported' };
  }
  if (typeof params.subject_token !== 'string' || params.subject_token === '') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'subject_token is required' };
  }
  if (params.subject_token_type !== ACCESS_TOKEN_TYPE) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'subject_token_type must be ' + ACCESS_TOKEN_TYPE };
  }
  if (params.requested_token_type != null && params.requested_token_type !== ACCESS_TOKEN_TYPE) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'requested_token_type must be ' + ACCESS_TOKEN_TYPE };
  }
  // Refused rather than ignored: a client that asked to narrow must not
  // believe it did.
  if (params.scope != null && params.scope !== '') {
    return { ok: false, status: 400, error: 'invalid_scope', description: 'scope narrowing is not available on this grant' };
  }
  for (const value of [params.resource, params.audience]) {
    if (value == null || value === '') continue;
    if (Array.isArray(value)) return { ok: false, status: 400, error: 'invalid_target', description: 'one resource per request' };
    if (typeof value !== 'string') return { ok: false, status: 400, error: 'invalid_request', description: 'resource and audience must be strings' };
    if (!withinResourceCap(value, [issuer]) || !sameResource(value, issuer)) {
      return { ok: false, status: 400, error: 'invalid_target', description: 'the requested resource is not this server' };
    }
  }
  // Not the target of the requested token (that is `resource`): the resource
  // URL the subject token was presented at, one plain URL (no placeholder).
  const presentedAt = params.subject_token_resource;
  if (presentedAt != null && presentedAt !== '') {
    if (Array.isArray(presentedAt)) return { ok: false, status: 400, error: 'invalid_target', description: 'one resource per request' };
    if (typeof presentedAt !== 'string') {
      return { ok: false, status: 400, error: 'invalid_request', description: 'subject_token_resource must be a string' };
    }
    if (!withinResourceCap(presentedAt, callerAudiences) || !isValidResource(presentedAt) || presentedAt.includes(USERNAME_PLACEHOLDER)) {
      return { ok: false, status: 400, error: 'invalid_target', description: 'subject_token_resource is not a valid resource' };
    }
  }
  return null;
}
