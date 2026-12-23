/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `grant_type=authorization_code` handler.
 *
 * Exchange flow:
 *   1. Consume the code row atomically (key: `oauth-ac/<sha256(code)>`;
 *      single-use, reuse → invalid_grant). The row carries the id of the
 *      access minted at /accept (see accept.ts for why creation happens
 *      there) and the id of the core that minted it, never its token.
 *   2. Verify PKCE: SHA256(code_verifier) base64url == codeChallenge.
 *   3. Verify the row against the request: the client's revoke epoch,
 *      client_id, redirect_uri, the issuer (RFC 9207) and the resource
 *      (RFC 8707).
 *   4. Authenticate the client and check it is available here.
 *   5. Read the access back from this core's storage (it must be the
 *      issuing core: the token is not in the platform store), bind it to the
 *      DPoP key when a proof was given.
 *   6. Registry client: the subject, the response parts (hooks) and the
 *      OpenID Connect nonce burn.
 *   7. Mint a refresh token when the client may have one, persist via
 *      storage.setRefresh.
 *   8. Return RFC 6749 §5.1 JSON + Pryv `apiEndpoint` extension for the
 *      multi-core home-core hint (left out for an aliased registry grant).
 * A refusal after step 1 revokes the access minted at /accept (best effort,
 * on the issuing core only).
 *
 * Reuse detection: a consumed code is gone, so its second presentation
 * cannot be told from an expired or unknown code. Each of them emits the
 * audit signal (`oauth.code.reused`); nothing derived from the first
 * exchange is revoked.
 */

import crypto from 'node:crypto';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { generateToken } from '../secureToken.ts';
import * as storage from '../storage.ts';
import type { OAuthCode, LegacyOAuthCode } from '../storage.ts';
import type { LaunchContext } from '../launchState.ts';
import { audit } from '../audit.ts';
import { getClient, isRegistryClient, clientUnavailable } from '../clientRegistry.ts';
import { authenticateClient } from '../clientSecret.ts';
import { tokenEndpointAudiences, issuerFromConfig } from '../issuer.ts';
import { prepareRegistryResponse } from '../responseHooks.ts';
import type { RegistryResponseParts } from '../responseHooks.ts';
import { revokeOrphanAccess } from '../orphanAccess.ts';
import { logServerError, logServerWarning } from '../serverLog.ts';
import { clientLifetimes, offlineAccessAllowed } from '../clientLifetimes.ts';
import { checkTokenResource } from '../resourceIndicator.ts';
import { boundAccountRefusal } from '../accountBinding.ts';
import { reassertPermanentRow } from '../clientMetadata.ts';

/** RFC 7636 §4.1 code_verifier: 43 to 128 unreserved characters. */
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** Shortest time an OpenID Connect nonce stays burnt after its id_token (seconds). */
const NONCE_BURN_MIN_SECONDS = 3600;

/** Read a live access from this core's storage; null when absent, deleted or expired. */
export type AuthCodeAccessResolver = (params: {
  userId: string; username: string; accessId: string; clientId: string;
}) => Promise<{
  accessToken: string;
  apiEndpoint: string;
  /** What the session row stores, without its selfRevoke override (the scope echo input). */
  permissions?: Array<Record<string, unknown>>;
  /** The launch context the session records (registry clients), if any. */
  launch?: LaunchContext;
} | null>;

/** Delete an access from this core's storage (best-effort orphan cleanup); false when there was none to delete. */
export type AuthCodeAccessRevoker = (params: {
  userId: string; username: string; accessId: string; clientId: string;
}) => Promise<boolean | void>;

export type AuthCodeDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  /**
   * Required when the exchange carries a verified DPoP proof: writes
   * the key-thumbprint binding onto the access pre-minted at /accept.
   * The dispatcher guarantees it is present whenever dpopJkt is.
   */
  bindAccessDpop?: (params: {
    userId: string; username: string; accessId: string; clientId: string; jkt: string;
  }) => Promise<void>;
  /** Reads the pre-minted access back by id (its token is not in the code row). */
  resolveAccess?: AuthCodeAccessResolver;
  /** Deletes an orphaned pre-minted access from this core's storage. */
  revokeAccessLocal?: AuthCodeAccessRevoker;
  /**
   * Canonical username for a user id, from THIS core's local users index;
   * null when the user is not (or no longer) on this core. The code row
   * carries the user id only: PlatformDB is replicated to every core and
   * must not hold usernames.
   */
  resolveUsername: UsernameResolver;
  /** The id a registry client sees for the user, or null when the grant is gone. */
  resolveGrantSubject?: GrantSubjectResolver;
  /** The issuer the token request is served by (a per-user one); absent: the configured issuer. */
  requestIssuer?: string;
  /** A code of an account suspended since its consent mints nothing. */
  isAccountSuspended?: (userId: string) => Promise<boolean>;
};

/**
 * The id a registry client sees for the user: the grant's alias when the grant
 * is aliased (`aliased`), the user's stable id otherwise. Null when the grant
 * is gone.
 */
export type GrantSubjectResolver = (params: {
  userId: string; username: string; dataGrantAccessId: string;
}) => Promise<{ subject: string; aliased: boolean; grantState?: unknown } | null>;

/** Canonical username for a user id on this core, or null when absent. */
export type UsernameResolver = (userId: string) => Promise<string | null>;

export type GrantParams = {
  code?: string;
  code_verifier?: string;
  client_id?: string;
  redirect_uri?: string;
  /** Confidential-client auth (client_secret_post). */
  client_secret?: string;
  /** Decoded Authorization: Basic credentials, when present (client_secret_basic). */
  basic?: { client_id: string; client_secret: string } | null;
  /** Confidential-client auth (private_key_jwt, RFC 7521/7523). */
  client_assertion?: string;
  client_assertion_type?: string;
  /** RFC 8707 resource indicator: when given, the one the authorization named. */
  resource?: unknown;
};

/**
 * Run the grant. Returns the response body on success, or an OAuth
 * error object on failure. The caller (token.ts route) translates that
 * into the appropriate HTTP status + headers.
 */
export async function handleAuthorizationCode (
  deps: AuthCodeDeps,
  params: GrantParams,
  /** RFC 7638 thumbprint of a proof VERIFIED by the dispatcher, or null. */
  dpopJkt: string | null = null
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; description?: string }
> {
  const coreId = String(deps.config.get('core:id') ?? 'single');
  if (typeof params.code !== 'string' || params.code === '') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'code is required' };
  }
  if (typeof params.code_verifier !== 'string' || params.code_verifier === '') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'code_verifier is required (PKCE mandatory)' };
  }
  if (!PKCE_VERIFIER_RE.test(params.code_verifier)) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'code_verifier must be 43 to 128 characters of [A-Za-z0-9-._~] (RFC 7636)' };
  }
  if (typeof params.client_id !== 'string' || params.client_id === '') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'client_id is required' };
  }
  if (typeof params.redirect_uri !== 'string' || params.redirect_uri === '') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'redirect_uri is required' };
  }

  // ATOMIC single-use: consume deletes-and-returns in one linearized op, so
  // two concurrent `/token` submissions of the same code cannot both win:
  // exactly one gets the row, the other gets null. (getCode + deleteCode
  // raced: both reads saw the row before either deleted.)
  const row = await storage.consumeCode(deps.platform, params.code);
  if (row == null) {
    // Either expired/never-issued OR already-exchanged: no record of
    // consumed codes is kept, so they are not told apart.
    // Nothing was consumed here, so there is no orphaned access to revoke.
    await audit('oauth.code.reused', { clientId: params.client_id, codeId: storage.hashSecret(params.code) });
    return { ok: false, status: 400, error: 'invalid_grant', description: 'code is invalid or already used' };
  }

  // Past this point the code IS consumed (single-use): the access pre-minted
  // at /accept is now orphaned unless this exchange succeeds. completeExchange
  // runs the rest of the flow; the single guarded exit below then revokes that
  // orphan on ANY failure return or throw (present or future branch), so an abandoned
  // access is not left alive until its own TTL. The success path returns the
  // access to the client, so it is (correctly) not revoked. The access lives
  // on the issuing core, so only that core can delete it from storage; a row
  // from before hashed codes still carries the token and is revoked over HTTP.
  // The row carries no username (PlatformDB is replicated and must not hold
  // one): resolve it from this core's local index. Only a row this core
  // issued is resolved; another core's row is refused in resolveIssuedAccess
  // without touching the local index. A user gone since /accept has no
  // storage left to read, bind or clean: nothing is called for them.
  // Resolved BEFORE the PKCE / client checks on purpose: the orphan revoke
  // below needs the username on every failure path. A resolver that throws
  // answers 500 and skips that revoke (the access then dies by its own TTL).
  let username: string | null = null;
  if (!isLegacy(row) && row.coreId === coreId) {
    try {
      username = await deps.resolveUsername(row.userId);
    } catch (err) {
      logServerError('authorization_code: username resolution failed', err);
      return { ok: false, status: 500, error: 'server_error', description: 'failed to resolve the authorizing user' };
    }
    if (username == null) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'the authorized access is no longer valid' };
    }
  }

  // A throw after the consume (a client check refused because the
  // password-check slots are busy, a platform database that does not answer
  // the refresh-token write, ...) is answered by the route guard. The code is
  // spent by then, so its access is revoked as on any other failure before
  // the error goes on.
  let outcome: Awaited<ReturnType<typeof completeExchange>> | null = null;
  let thrown: unknown = null;
  try {
    outcome = await completeExchange(row);
  } catch (err) {
    thrown = err;
  }
  if ((outcome == null || !outcome.ok) && row.accessId != null) {
    if (isLegacy(row)) {
      if (row.accessToken != null && row.apiEndpoint != null) {
        await revokeOrphanAccess({ apiEndpoint: row.apiEndpoint, accessToken: row.accessToken, accessId: row.accessId });
      }
    } else if (row.coreId === coreId && username != null && typeof deps.revokeAccessLocal === 'function') {
      try {
        const revoked = await deps.revokeAccessLocal({ userId: row.userId, username, accessId: row.accessId, clientId: row.clientId });
        if (revoked !== false) await audit('oauth.token.revoked', { clientId: row.clientId, userId: row.userId, accessId: row.accessId, reason: 'issuance failed' });
      } catch (err) {
        // Best-effort: the access then dies by its own (short) TTL.
        logServerError('authorization_code: orphan access revoke failed', err);
      }
    }
  }
  if (outcome == null) throw thrown;
  return outcome;

  async function completeExchange (row: OAuthCode | LegacyOAuthCode): Promise<
    | { ok: true; body: Record<string, unknown> }
    | { ok: false; status: number; error: string; description?: string }
  > {
    // The issuer that issued the code: a per-user one, or the configured one.
    const codeIssuer = row.issuer ?? issuerFromConfig(deps.config);
    // PKCE: SHA256(code_verifier) base64url == row.codeChallenge.
    const computed = crypto.createHash('sha256').update(params.code_verifier as string).digest('base64')
      .replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    if (computed !== row.codeChallenge) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'PKCE verification failed' };
    }
    // A client revoked at or after this code was issued (or up to the
    // epoch's clock margin before, `issuedBeforeClientRevoke`): the code is void,
    // whatever became of the client since (registered again, or a metadata
    // document's row re-created). Read directly, not from the per-core cache.
    let revokedAt: number | null;
    try {
      revokedAt = await storage.getRevokedAt(deps.platform, row.clientId);
    } catch (err) {
      logServerError('authorization_code: reading the client revoke epoch failed', err);
      return { ok: false, status: 500, error: 'server_error', description: 'failed to read the client' };
    }
    if (storage.issuedBeforeClientRevoke(storage.codeIssuedAt(row as { issuedAt?: number; expiresAt: number }), revokedAt)) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'code is invalid or already used' };
    }

    if (params.client_id !== row.clientId) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'client_id mismatch' };
    }
    if (params.redirect_uri !== row.redirectUri) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'redirect_uri mismatch' };
    }
    // RFC 9207 mix-up defence: a code is redeemed at the issuer that issued
    // it (a per-user issuer's code at that host only), consumed otherwise.
    if (codeIssuer !== (deps.requestIssuer || issuerFromConfig(deps.config))) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'code was not issued by this issuer' };
    }
    // RFC 8707 § 2.2: a resource named here must be the one the code was
    // issued for; a refusal consumes the code like the other bindings.
    const resourceRefusal = checkTokenResource(params.resource, row.audience);
    if (resourceRefusal != null) return resourceRefusal;
    // An account suspended since the consent: nothing is minted (the code is
    // spent and its access revoked below; a consent is made again once the
    // account is reactivated).
    if (deps.isAccountSuspended != null && await deps.isAccountSuspended(row.userId)) {
      return { ok: false, status: 400, error: 'invalid_grant', description: 'the account is suspended' };
    }

    // Confidential-client authentication (RFC 6749 §4.1.3): a client that
    // has a client_secret or a key set on file MUST authenticate with it.
    // PKCE is mandatory for every client, so a public client (no credential
    // on file) authenticates with nothing here. When Basic credentials are
    // presented their client_id must match.
    if (params.basic != null && params.basic.client_id !== params.client_id) {
      return { ok: false, status: 401, error: 'invalid_client', description: 'client_id mismatch between request and Basic authorization' };
    }
    const client = await getClient(deps.platform, params.client_id as string);
    const presentedSecret = params.basic?.client_secret ?? params.client_secret;
    const auth = await authenticateClient({
      client,
      clientId: params.client_id as string,
      presentedSecret,
      assertion: params.client_assertion,
      assertionType: params.client_assertion_type,
      platform: deps.platform,
      expectedAudiences: tokenEndpointAudiences(deps.config, deps.requestIssuer),
    });
    if (!auth.ok) {
      return { ok: false, status: auth.status, error: auth.error, description: auth.description };
    }
    const unavailable = client != null ? clientUnavailable(client, deps.config) : null;
    if (unavailable != null) {
      return { ok: false, status: 400, error: 'unauthorized_client', description: unavailable.description };
    }

    if (!row.accessId) {
      // Should not happen if accept.ts ran cleanly. Defensive guard so a
      // future refactor doesn't silently return a half-formed response.
      return { ok: false, status: 500, error: 'server_error', description: 'code row missing access details (accept-time provisioning skipped?)' };
    }
    const issued = await resolveIssuedAccess(row, row.accessId);
    if (!issued.ok) return issued;
    const { accessToken, apiEndpoint } = issued;
    // The scope echo reads the session as minted at /accept (its stored row),
    // not the consent on the code row: a grant narrowed since, or a feature
    // its defaults forbid, would make this answer and the refresh disagree.
    const sessionPermissions = issued.permissions ?? ((row.permissions ?? []) as unknown as Array<Record<string, unknown>>);
    // The launch the session minted at /accept records (the code row carries
    // none): handed to the hooks and kept on the refresh chain.
    const launch: LaunchContext | undefined = issued.launch;

    // DPoP binding (RFC 9449 §5): stamp the pre-minted access with the
    // proof key's thumbprint BEFORE issuing any credential: a binding
    // failure must not leave a bound-looking chain with an unbound
    // access. On failure the code is already consumed (single-use); the
    // client re-authorizes, which is the safe direction.
    if (dpopJkt != null) {
      if (typeof deps.bindAccessDpop !== 'function') {
        return { ok: false, status: 500, error: 'server_error', description: 'DPoP binding is not wired on this deployment' };
      }
      try {
        // A legacy row is not resolved above (its access is read from the
        // row itself); the binding still writes this core's storage.
        const bindUsername = username ?? await deps.resolveUsername(row.userId);
        if (bindUsername == null) throw new Error('user not on this core');
        await deps.bindAccessDpop({ userId: row.userId, username: bindUsername, accessId: row.accessId, clientId: row.clientId, jkt: dpopJkt });
      } catch {
        return { ok: false, status: 500, error: 'server_error', description: 'failed to bind the access to the DPoP key' };
      }
    }

    // Registry client: scope echo, extras and hooks are computed BEFORE the
    // refresh row exists, so a failing hook leaves none behind.
    let registry: RegistryResponseParts | null = null;
    // An aliased grant never reveals the username: no apiEndpoint then.
    let registryAliased = true;
    if (row.kind === 'registry') {
      if (!isRegistryClient(client)) {
        return { ok: false, status: 400, error: 'invalid_grant', description: 'the client registration changed, restart the authorization flow' };
      }
      // A client bound to one account: the code of another account, or one
      // issued before an unbind, is refused (the session minted at /accept is
      // removed on the way out).
      try {
        const notServed = await boundAccountRefusal(deps.platform, client, row.clientId, row.userId);
        if (notServed != null) return notServed;
      } catch (err) {
        logServerError('authorization_code: reading the client binding failed', err);
        return { ok: false, status: 500, error: 'server_error', description: 'failed to read the client binding' };
      }
      let resolved: { subject: string; aliased: boolean; grantState?: unknown } | null;
      try {
        resolved = row.dataGrantAccessId != null && typeof deps.resolveGrantSubject === 'function' && username != null
          ? await deps.resolveGrantSubject({ userId: row.userId, username, dataGrantAccessId: row.dataGrantAccessId })
          : null;
      } catch (err) {
        logServerError('authorization_code: grant subject resolution failed', err);
        return { ok: false, status: 500, error: 'server_error', description: 'failed to build the token response' };
      }
      // No subject: the consent was withdrawn between /accept and this
      // exchange. A dead grant, not a server fault; the session minted at
      // /accept is removed on the way out.
      if (resolved == null) {
        return { ok: false, status: 400, error: 'invalid_grant', description: 'the consent behind this code is no longer valid' };
      }
      registryAliased = resolved.aliased;
      try {
        registry = await prepareRegistryResponse({
          client: client!,
          grantType: 'authorization_code',
          issuer: codeIssuer,
          config: deps.config,
          coreTokens: row.coreTokens ?? [],
          grammarTokens: row.grammarTokens ?? [],
          permissions: sessionPermissions,
          subject: resolved.subject,
          aliased: resolved.aliased,
          grantState: resolved.grantState,
          ...(row.nonce != null ? { nonce: row.nonce } : {}),
          ...(row.authTime != null ? { authTime: row.authTime } : {}),
          ...(row.audience != null ? { audience: row.audience } : {}),
          ...(launch != null ? { launch } : {}),
        });
      } catch (err) {
        logServerError('authorization_code: registry token response failed', err);
        return { ok: false, status: 500, error: 'server_error', description: 'failed to build the token response' };
      }
      // One id_token per (client, nonce): burnt now, before any refresh row,
      // so a second exchange carrying the same nonce never gets one.
      if (registry.extra.id_token != null && row.nonce != null) {
        let fresh: boolean;
        try {
          // Kept while the id_token and any authorization carrying the nonce
          // could still be presented.
          const until = Math.max(registry.idTokenExpiresAt ?? 0, Math.floor(Date.now() / 1000) + NONCE_BURN_MIN_SECONDS);
          fresh = await storage.markNonceUsed(deps.platform, row.clientId, row.nonce, until * 1000);
        } catch (err) {
          logServerError('authorization_code: nonce burn failed', err);
          return { ok: false, status: 500, error: 'server_error', description: 'failed to build the token response' };
        }
        if (!fresh) {
          logServerWarning('authorization_code: OpenID Connect nonce replayed by client "' + row.clientId + '"');
          // Same class as a reused code; the code is named by its hash, the
          // nonce not at all.
          await audit('oauth.nonce.reused', {
            clientId: row.clientId,
            userId: row.userId,
            codeId: storage.hashSecret(params.code as string),
          });
          return { ok: false, status: 400, error: 'invalid_grant', description: 'nonce already used' };
        }
      }
    }

    // Mint refresh token. Sliding TTL with absolute cap (the client's own
    // lifetimes, clamped to the platform's). A registry client gets one only
    // when `offline_access` was granted; no client whose row withholds
    // offline access gets one.
    const { accessTokenTTL, refreshTokenTTL, refreshTokenAbsoluteTTL } = clientLifetimes(deps.config, client);
    const now = Date.now();
    const refreshToken = (registry == null || registry.refresh) && offlineAccessAllowed(client) ? generateToken() : null;
    if (refreshToken != null) {
      await storage.setRefresh(deps.platform, coreId, refreshToken, {
        clientId: row.clientId,
        userId: row.userId,
        scope: row.scope,
        issuedAt: now,
        lastUsedAt: now,
        expiresAt: now + refreshTokenTTL * 1000,
        absoluteExpiresAt: now + refreshTokenAbsoluteTTL * 1000,
        // Granular (cmc) grants: the refresh chain stays bound to the
        // durable data-grant (refresh dies when the consent is revoked)
        // and carries this session's granted subset for the re-mints.
        ...(row.dataGrantAccessId != null ? { dataGrantAccessId: row.dataGrantAccessId } : {}),
        ...(row.permissions != null ? { permissions: row.permissions } : {}),
        ...(dpopJkt != null ? { jkt: dpopJkt } : {}),
        ...(row.kind === 'registry'
          ? { kind: 'registry' as const, coreTokens: row.coreTokens ?? [], grammarTokens: row.grammarTokens ?? [] }
          : {}),
        ...(row.audience != null ? { audience: row.audience } : {}),
        ...(row.issuer != null ? { issuer: row.issuer } : {}),
        // The chain keeps the launch even once the session it backs is gone.
        ...(row.kind === 'registry' && launch != null ? { launch } : {}),
        // The session this chain backs: retired at its first rotation.
        accessId: row.accessId,
      });
      // The session's index row names its refresh token, so deleting the
      // session ends the chain. Never fails the exchange.
      try {
        await storage.setSessionIndexRefresh(deps.platform, accessToken, refreshToken);
      } catch (err) {
        logServerError('authorization_code: session index update failed (deleting the session will not end its refresh chain)', err);
      }
    }

    // A registry client: the tokens actually granted (the scope answer).
    const grantedScope = registry != null ? registry.scopeTokens : row.scope;
    await audit('oauth.code.exchanged', {
      clientId: row.clientId,
      userId: row.userId,
      codeId: storage.hashSecret(params.code as string),
      grantedScope,
    });
    await audit('oauth.token.issued.authorization_code', {
      clientId: row.clientId,
      userId: row.userId,
      grantedScope,
      accessId: row.accessId,
      ...(dpopJkt != null ? { dpopJkt } : {}),
    });
    // A token for this client exists now: its row must not read as provisional.
    await reassertPermanentRow(deps.platform, client);

    if (registry != null) {
      return {
        ok: true,
        body: {
          ...registry.extra,
          access_token: accessToken,
          token_type: dpopJkt != null ? 'DPoP' : 'Bearer',
          expires_in: accessTokenTTL,
          ...(refreshToken != null ? { refresh_token: refreshToken } : {}),
          scope: registry.scopeTokens.join(' '),
          ...(registryAliased ? {} : { apiEndpoint }),
        },
      };
    }
    return {
      ok: true,
      body: {
        access_token: accessToken,
        token_type: dpopJkt != null ? 'DPoP' : 'Bearer',
        expires_in: accessTokenTTL,
        ...(refreshToken != null ? { refresh_token: refreshToken } : {}),
        scope: row.scope.join(' '),
        apiEndpoint,
      },
    };
  }

  /**
   * The access pre-minted at /accept, as the client receives it. A legacy
   * row still carries it; a current row carries only its id, and only the
   * issuing core can read the token from its own storage.
   */
  async function resolveIssuedAccess (row: OAuthCode | LegacyOAuthCode, accessId: string): Promise<
    | { ok: true; accessToken: string; apiEndpoint: string; permissions?: Array<Record<string, unknown>>; launch?: LaunchContext }
    | { ok: false; status: number; error: string; description?: string }
  > {
    if (isLegacy(row)) {
      if (!row.accessToken || !row.apiEndpoint) {
        return { ok: false, status: 500, error: 'server_error', description: 'code row missing access details (accept-time provisioning skipped?)' };
      }
      return { ok: true, accessToken: row.accessToken, apiEndpoint: row.apiEndpoint };
    }
    if (row.coreId !== coreId) {
      // The exchange must reach the core that ran /accept (the issuer
      // resolves to the user's home core, see issuer.ts). Uniform answer
      // to the client; the routing fault is for the operator.
      logServerError('authorization_code: code issued by core "' + String(row.coreId) +
        '" was presented to core "' + coreId + '"; check issuer routing', null);
      return { ok: false, status: 400, error: 'invalid_grant', description: 'code is invalid or already used' };
    }
    if (typeof deps.resolveAccess !== 'function') {
      return { ok: false, status: 500, error: 'server_error', description: 'access resolution is not wired on this deployment' };
    }
    if (username == null) {
      // Unreachable: a current row of this core was resolved (or refused) above.
      return { ok: false, status: 500, error: 'server_error', description: 'the authorizing user was not resolved' };
    }
    let resolved;
    try {
      resolved = await deps.resolveAccess({ userId: row.userId, username, accessId, clientId: row.clientId });
    } catch (err) {
      logServerError('authorization_code: access resolution failed', err);
      return { ok: false, status: 500, error: 'server_error', description: 'failed to read the issued access' };
    }
    if (resolved == null) {
      // Deleted or expired between /accept and /token.
      return { ok: false, status: 400, error: 'invalid_grant', description: 'the authorized access is no longer valid' };
    }
    return {
      ok: true,
      accessToken: resolved.accessToken,
      apiEndpoint: resolved.apiEndpoint,
      ...(Array.isArray(resolved.permissions) ? { permissions: resolved.permissions } : {}),
      ...(resolved.launch != null ? { launch: resolved.launch } : {}),
    };
  }
}

function isLegacy (row: OAuthCode | LegacyOAuthCode): row is LegacyOAuthCode {
  return (row as LegacyOAuthCode).legacy === true;
}
