/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: the authentication of a token-exchange caller (RFC 8693), shared by
 * both subject token types (a session token, a shared access token). Runs
 * before anything else: an unauthenticated caller learns nothing, and nothing
 * is audited for it.
 *
 * The caller's row is read from this core's own copy of the platform data
 * (`localHit`: a row not found there is confirmed at the leader). A secret
 * that copy does not verify is checked against the row the leader holds
 * (a rotation not replicated here yet); an assertion is not checked twice
 * (its `jti` is burnt on first use).
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient } from '../storage.ts';
import { getClient } from '../clientRegistry.ts';
import { authenticateClient } from '../clientSecret.ts';
import { isConfidentialClient } from '../clientAuth.ts';
import { tokenEndpointAudiences } from '../issuer.ts';

export const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
/** A session token (subject), and the type of every token an exchange issues. */
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export type ExchangeCallerDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  /** The issuer the token request is served by (a client assertion names it). */
  requestIssuer?: string;
};

export type ExchangeCallerParams = {
  client_id?: unknown;
  client_secret?: unknown;
  basic?: { client_id: string; client_secret: string } | null;
  client_assertion?: unknown;
  client_assertion_type?: unknown;
};

/** An authenticated caller. */
export type ExchangeCaller = {
  clientId: string;
  /** Its row: this core's copy, or the leader's when the copy did not verify. */
  caller: OAuthClient;
  /** The caller's row was read at the leader in this request. */
  callerFromLeader: boolean;
  /**
   * The presented credentials against the caller's row as the leader holds
   * it: the leader's row when it verifies (`same`: it holds the credentials
   * of `copy`), else null.
   */
  atLeader: (copy: OAuthClient) => Promise<{ row: OAuthClient | null; same: boolean }>;
};

/** The uniform answer of a caller that did not authenticate. */
export const UNAUTHENTICATED = Object.freeze({
  ok: false as const, status: 401, error: 'invalid_client', description: 'client authentication failed',
});

/** Authenticate the caller of a token exchange, or null (answer `UNAUTHENTICATED`). */
export async function authenticateExchangeCaller (deps: ExchangeCallerDeps, params: ExchangeCallerParams): Promise<ExchangeCaller | null> {
  const clientId = typeof params.client_id === 'string' ? params.client_id : '';
  if (clientId === '' || (params.basic != null && params.basic.client_id !== clientId)) return null;
  const assertionPresented = typeof params.client_assertion === 'string' && params.client_assertion.length > 0;
  const authenticate = async (client: OAuthClient): Promise<boolean> => (await authenticateClient({
    client,
    clientId,
    presentedSecret: params.basic?.client_secret ?? (typeof params.client_secret === 'string' ? params.client_secret : undefined),
    assertion: typeof params.client_assertion === 'string' ? params.client_assertion : undefined,
    assertionType: typeof params.client_assertion_type === 'string' ? params.client_assertion_type : undefined,
    platform: deps.platform,
    expectedAudiences: tokenEndpointAudiences(deps.config, deps.requestIssuer),
  })).ok;
  const atLeader = async (copy: OAuthClient): Promise<{ row: OAuthClient | null; same: boolean }> => {
    const row = await getClient(deps.platform, clientId);
    if (row == null || !isConfidentialClient(row)) return { row: null, same: false };
    if (credentialsOf(row) === credentialsOf(copy)) return { row, same: true };
    if (assertionPresented || !await authenticate(row)) return { row: null, same: false };
    return { row, same: false };
  };
  const local = await getClient(deps.platform, clientId, 'localHit');
  if (local == null || !isConfidentialClient(local)) return null;
  if (await authenticate(local)) return { clientId, caller: local, callerFromLeader: false, atLeader };
  if (assertionPresented) return null;
  const leader = await atLeader(local);
  if (leader.row == null || leader.same) return null;
  return { clientId, caller: leader.row, callerFromLeader: true, atLeader };
}

/** The credentials on a client row a caller authenticates with, as one comparable string. */
export function credentialsOf (client: OAuthClient): string {
  return JSON.stringify([
    client.tokenEndpointAuthMethod ?? null, client.clientSecretHash ?? null, client.previousSecretHash ?? null,
    client.previousSecretExpiresAt ?? null, client.jwks ?? null, client.jwksUri ?? null,
  ]);
}
