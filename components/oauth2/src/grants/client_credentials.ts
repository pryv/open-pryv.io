/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `grant_type=client_credentials` handler.
 *
 * Server-to-server flow. The OAuth client authenticates with its
 * client_id + client_secret (HTTP Basic per RFC 6749 §2.3.1, OR
 * client_secret_post in the body), or with a `private_key_jwt` assertion.
 * The minted access targets the App account's OWN underlying user: the app
 * accesses its own data; no end-user is involved.
 *
 * Per RFC 6749 §4.4.3: no refresh token issued. Repeat client_credentials
 * if the access expires.
 *
 * Scope (opaque raw tokens: the minted access always targets the
 * app's OWN account; permissions are fixed by the mint callback):
 *   - Body MAY include `scope` to request a narrower subset of the
 *     client's registered scopes.
 *   - Empty / missing → granted = registered scope minus cmc:* refs.
 *   - Anything outside the registered set, or any cmc:<offer-name>
 *     user-consent reference → invalid_scope.
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { authenticateClient } from '../clientSecret.ts';
import { getClient, clientUnavailable } from '../clientRegistry.ts';
import { tokenEndpointAudiences } from '../issuer.ts';
import { audit } from '../audit.ts';
import { logServerError } from '../serverLog.ts';
import { legacyAccountUsername } from '../storage.ts';
import { hasKeySet } from '../clientAuth.ts';
import { clientLifetimes } from '../clientLifetimes.ts';
import { indexSession } from '../sessionIndex.ts';
import type { UsernameResolver } from './authorization_code.ts';

/** Mints the app's access on its own account (storage-direct, like refresh's mintRefreshedAccess). */
export type MintClientAccess = (params: {
  userId: string;
  username: string;
  clientId: string;
  scope: string[];
  expiresAt: number;
}) => Promise<{ accessId: string; accessToken: string; apiEndpoint: string }>;

/**
 * Resolve the App account's username → userId on this core's local index.
 * Used only for a client row written before rows carried `accountUserId`
 * (each core's master boot converts the rows of its own accounts).
 */
export type ResolveAccountUserId = (username: string) => Promise<string | null>;

export type ClientCredentialsDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  mintClientAccess: MintClientAccess;
  resolveAccountUserId: ResolveAccountUserId;
  /** Canonical username for the account's user id on this core, or null when absent. */
  resolveUsername: UsernameResolver;
  /** The issuer the token request is served by (a client assertion names it); absent: the configured issuer. */
  requestIssuer?: string;
};

export type ClientCredentialsParams = {
  /** From body (client_secret_post); may also arrive via Authorization: Basic. */
  client_id?: string;
  client_secret?: string;
  scope?: string;
  /** Decoded Basic credentials if Authorization: Basic was used (the route extracts). */
  basic?: { client_id: string; client_secret: string } | null;
  /** Confidential-client auth (private_key_jwt, RFC 7521/7523). */
  client_assertion?: string;
  client_assertion_type?: string;
};

export async function handleClientCredentials (
  deps: ClientCredentialsDeps,
  params: ClientCredentialsParams
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; description?: string }
> {
  // Auth-method precedence per RFC 6749 §2.3.1: if both Basic and body
  // are present, Basic wins (a differing body client_id is ignored, not
  // refused as at the other grants). A client_assertion (private_key_jwt) is the
  // alternative confidential credential and takes precedence over a secret.
  const clientId = params.basic?.client_id ?? params.client_id;
  const clientSecret = params.basic?.client_secret ?? params.client_secret;
  const assertion = typeof params.client_assertion === 'string' && params.client_assertion.length > 0
    ? params.client_assertion
    : undefined;

  if (typeof clientId !== 'string' || clientId.length === 0) {
    return { ok: false, status: 401, error: 'invalid_client', description: 'client_id required' };
  }

  const client = await getClient(deps.platform, clientId);
  if (client == null) {
    return { ok: false, status: 401, error: 'invalid_client', description: 'unknown client' };
  }
  // client_credentials is a server-to-server grant: a PUBLIC client cannot
  // use it. The client must be confidential: a client_secret OR a key set
  // (inline or by jwks_uri, private_key_jwt) on file.
  const hasHash = typeof client.clientSecretHash === 'string' && client.clientSecretHash.length > 0;
  const hasJwks = hasKeySet(client);
  if (!hasHash && !hasJwks) {
    return { ok: false, status: 401, error: 'invalid_client', description: 'client has no client_secret configured — run `bin/oauth-client.js rotate-secret`' };
  }
  if (!Array.isArray(client.grantTypes) || !client.grantTypes.includes('client_credentials')) {
    return { ok: false, status: 400, error: 'unauthorized_client', description: 'client is not registered for client_credentials grant' };
  }
  // Verify the confidential credential (client_secret_basic/post OR
  // private_key_jwt). Uniform invalid_client on any failure. Before any
  // account check, so an unauthenticated caller cannot tell a misconfigured
  // client (500) from a wrong credential (401).
  const auth = await authenticateClient({
    client,
    clientId,
    presentedSecret: clientSecret,
    assertion,
    assertionType: params.client_assertion_type,
    platform: deps.platform,
    expectedAudiences: tokenEndpointAudiences(deps.config, deps.requestIssuer),
  });
  if (!auth.ok) {
    return { ok: false, status: auth.status, error: auth.error, description: auth.description };
  }
  // A suspended client (or one under review) gets no token, as at the other grants.
  const unavailable = clientUnavailable(client, deps.config);
  if (unavailable != null) {
    return { ok: false, status: 400, error: 'unauthorized_client', description: unavailable.description };
  }

  const accountUserId = typeof client.accountUserId === 'string' && client.accountUserId.length > 0
    ? client.accountUserId
    : null;
  const legacyUsername = accountUserId == null ? legacyAccountUsername(client) : null;
  if (accountUserId == null && legacyUsername == null) {
    logServerError('client_credentials: client "' + clientId + '" has no account reference', null);
    return { ok: false, status: 500, error: 'server_error', description: 'client metadata missing accountUserId (re-run bin/oauth-client.js create)' };
  }

  // Scope tokens are OPAQUE for this grant: the minted access always
  // manages the app's OWN account (permissions are fixed by the mint
  // callback, not scope-derived), so narrowing is a plain raw-token
  // subset check against the registered set, no grammar parse.
  const registered = new Set<string>(client.scope ?? []);
  let granted: string[];
  if (typeof params.scope === 'string' && params.scope.length > 0) {
    granted = params.scope.split(/\s+/).filter((s) => s.length > 0);
    for (const g of granted) {
      if (!registered.has(g)) {
        return { ok: false, status: 400, error: 'invalid_scope', description: `requested scope "${g}" is not registered for this client` };
      }
    }
    // cmc offer references are user-consent grants, meaningless on
    // the app's own account. Reject them when explicitly requested.
    if (granted.some((g) => g.startsWith('cmc:'))) {
      return { ok: false, status: 400, error: 'invalid_scope', description: 'cmc:<offer-name> scopes are user-consent grants; not available to client_credentials' };
    }
  } else {
    granted = [...registered].filter((g) => !g.startsWith('cmc:'));
  }

  // The minted access targets the App account's per-user storage, which
  // only its home core holds. The row carries the account's user id (a row
  // written before that carries the username, resolved here once); the
  // username is always the canonical one from this core's local index,
  // never a stored value. A registered client whose account is not on this
  // core is a deployment inconsistency the operator must see: 500.
  const userId = accountUserId ?? await deps.resolveAccountUserId(legacyUsername as string);
  const username = userId == null ? null : await deps.resolveUsername(userId);
  if (userId == null || username == null) {
    logServerError('client_credentials: the account of client "' + clientId + '" is not hosted on this core ' +
      'or no longer exists (run bin/oauth-client.js on its home core)', null);
    return { ok: false, status: 500, error: 'server_error', description: 'the application account is not hosted on this core or no longer exists' };
  }

  const { accessTokenTTL } = clientLifetimes(deps.config, client);
  const expiresAt = Date.now() + accessTokenTTL * 1000;
  let access;
  try {
    access = await deps.mintClientAccess({
      userId,
      username,
      clientId,
      scope: granted,
      expiresAt,
    });
  } catch (err: unknown) {
    logServerError('client_credentials: mintClientAccess failed', err);
    return {
      ok: false,
      status: 500,
      error: 'server_error',
      description: 'failed to mint access',
    };
  }

  // Indexed like every other session, so the client can revoke the token
  // (RFC 7009) and a resource server can introspect it (RFC 7662). Never
  // fails the grant (see sessionIndex.ts).
  await indexSession(deps.platform, access.accessToken, {
    userId,
    accessId: access.accessId,
    clientId,
    coreId: String(deps.config.get('core:id') ?? 'single'),
    expiresAt,
  });

  await audit('oauth.token.issued.client_credentials', {
    clientId,
    userId, // app-account principal: this grant is user-scoped (its own trail)
    grantedScope: granted,
    accessId: access.accessId,
  });

  return {
    ok: true,
    body: {
      access_token: access.accessToken,
      token_type: 'Bearer',
      expires_in: accessTokenTTL,
      scope: granted.join(' '),
      apiEndpoint: access.apiEndpoint,
      // Per RFC 6749 §4.4.3: no refresh_token for this grant.
    },
  };
}
