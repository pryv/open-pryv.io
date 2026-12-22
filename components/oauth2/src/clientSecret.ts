/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: client_secret hashing helpers, and client authentication at the
 * endpoints that authenticate a client (`authenticateClient`).
 *
 * bcrypt is the operator-vetted choice (already in deps). Functionally
 * equivalent to Argon2id for OAuth's needs: one-way, salted, slow
 * enough that an offline crack costs more than legitimate use. Cost
 * factor 10 (the bcrypt default) → ~100ms/verify on commodity hardware:
 * fine for a token-endpoint call rate; impossibly slow for a brute
 * force. A secret checked successfully is not checked by bcrypt again for
 * `oauth:clientSecretCacheSeconds` in the same process (introspection and
 * token exchange call at a resource server's request rate); see
 * `clientSecretCache.ts`.
 *
 * The hash is safe to replicate cluster-wide (PlatformDB
 * `oauth-client/<id>.clientSecretHash`). The plaintext is shown to the
 * operator exactly ONCE at mint time (CLI prints to stdout) and never
 * stored.
 */

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { encryption, concurrencyLimit } from 'utils';
import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { verifyClientAssertion, ClientAssertionError, CLIENT_ASSERTION_TYPE } from './clientAssertion.ts';
import { markClientAssertionJtiUsed } from './storage.ts';
import { hasKeySet } from './clientAuth.ts';
import { getClientJwks, JwksFetchError } from './jwksUri.ts';
import { logServerError, logServerWarning } from './serverLog.ts';
import { cachedSecretCheck, rememberSecretCheck } from './clientSecretCache.ts';
// bcrypt ships no type declarations: keep it on the require shim so the
// import does not trip noImplicitAny (real ESM import needs @types/bcrypt).
const require = createRequire(import.meta.url);
const bcrypt = require('bcrypt');

/** Cost factor: 10 ≈ 100ms/verify on commodity hardware. */
const BCRYPT_COST = 10;

/** Plaintext secret length in bytes (256 bits of entropy after base64url). */
const SECRET_BYTES = 32;

/**
 * Mint a fresh client_secret. Returns BOTH the plaintext (show to the
 * operator once) AND the bcrypt hash (persist in PlatformDB).
 */
export async function mintSecret (): Promise<{ plaintext: string; hash: string }> {
  const plaintext = base64url(crypto.randomBytes(SECRET_BYTES));
  // Same per-process bcrypt slots as the account passwords.
  const hash = await encryption.withBcryptSlot((): Promise<string> => bcrypt.hash(plaintext, BCRYPT_COST));
  return { plaintext, hash };
}

/**
 * Constant-time verify a presented secret against a stored hash.
 * Returns false on any error (missing hash, malformed presentation,
 * bcrypt failure). The one error it throws is a `CapacityRefusal`: the check
 * was not run because the server's bcrypt slots are busy, which must answer
 * "retry later", never "wrong secret".
 */
export async function verifySecret (presented: string, hash: string): Promise<boolean> {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  if (typeof hash !== 'string' || hash.length === 0) return false;
  try {
    return await encryption.withBcryptSlot((): Promise<boolean> => bcrypt.compare(presented, hash));
  } catch (err: unknown) {
    if (concurrencyLimit.isCapacityRefusal(err)) throw err;
    return false;
  }
}

/**
 * Outcome of a client-authentication check at the token endpoint.
 * `ok: false` carries the RFC 6749 fields the grant returns verbatim.
 */
export type ClientAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string; description: string };

/**
 * A single uniform failure for the `private_key_jwt` (assertion) path:
 * bad signature, bad claims, replayed jti, wrong assertion type, or no
 * JWKS on file: all return the SAME `invalid_client` with no
 * distinguishing description, so the response is not an oracle.
 */
const ASSERTION_FAIL: ClientAuthResult = {
  ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed',
};

/** The client view authenticateClient needs: the registered method and the credentials on file (public keys / secret hashes). */
type ClientAuthView = {
  /** Registry clients: `none`, `client_secret_basic` or `private_key_jwt`; absent on app-account rows. */
  tokenEndpointAuthMethod?: unknown;
  clientSecretHash?: unknown;
  /** The secret replaced by the last rotation, accepted until `previousSecretExpiresAt` (ms). */
  previousSecretHash?: unknown;
  previousSecretExpiresAt?: unknown;
  jwks?: { keys: unknown[] };
  jwksUri?: unknown;
  tokenEndpointAuthSigningAlgs?: unknown;
  /** A metadata-document client: its URL, the `iss` / `sub` its assertions carry. */
  origin?: unknown;
  metadataUrl?: unknown;
} | null | undefined;

/**
 * Whether the secret replaced by the last rotation is still accepted: a hash
 * and an expiry on file, the expiry not reached.
 */
export function previousSecretValid (client: ClientAuthView, now: number = Date.now()): boolean {
  return typeof client?.previousSecretHash === 'string' && client.previousSecretHash.length > 0 &&
    typeof client.previousSecretExpiresAt === 'number' && now < client.previousSecretExpiresAt;
}

/** The longest window a rotated secret may stay valid (30 days, ms). */
export const MAX_PREVIOUS_SECRET_WINDOW_MS = 30 * 24 * 3600 * 1000;

/**
 * Authenticate a client per its confidentiality (token, introspection and
 * revocation endpoints).
 *
 * A client is CONFIDENTIAL when it has a `clientSecretHash`
 * (`client_secret_basic` / `client_secret_post`) OR a key set (inline `jwks` or `jwks_uri`)
 * (`private_key_jwt`) on file. A confidential client MUST authenticate
 * via one of its registered mechanisms. A client with neither is PUBLIC:
 * PKCE is its sole protection and no client authentication is required
 * (advertised as `none`). This makes every grant's behaviour match the
 * discovery document's `token_endpoint_auth_methods_supported`.
 *
 * A client registered with a method (`tokenEndpointAuthMethod`) authenticates
 * by that method only: a `client_secret_basic` (or `client_secret_post`)
 * client by its secret, never by an assertion, whatever keys the row holds;
 * a `private_key_jwt` client by an assertion, never by a secret. When the
 * credential of its method is not on file the client is refused, never taken
 * for a public one. A row without a method (app-account clients) or
 * registered `none` keeps the rule above, on the credentials on file.
 *
 * Precedence: when a `client_assertion` is presented it takes precedence
 * and is fully verified: a bad assertion fails even if a valid secret is
 * also presented. Every assertion-path failure is uniform `invalid_client`.
 *
 * `client` may be null (no cached registration): treated as public, so
 * callers that don't (yet) have a registration on the exchange path keep
 * working while confidential clients are still verified once registered.
 */
export async function authenticateClient (params: {
  client: ClientAuthView;
  /** The request's client_id (the row key): the assertion iss/sub check (unless a metadata-document client) + the jti burn. */
  clientId?: string | undefined;
  presentedSecret?: string | undefined;
  /** `client_assertion` form value (private_key_jwt), when present. */
  assertion?: string | undefined;
  /** `client_assertion_type` form value: must be the jwt-bearer URN. */
  assertionType?: string | undefined;
  /** Required to burn the assertion jti (single-use); absent → assertion path fails uniformly. */
  platform?: PlatformDB | undefined;
  /** Server-derived acceptable `aud` values (issuer + token-endpoint URLs, plus the endpoint's own at introspection and revocation). */
  expectedAudiences?: string[] | undefined;
  /** Injectable clock for tests (ms since epoch). */
  now?: number | undefined;
}): Promise<ClientAuthResult> {
  const method = params.client?.tokenEndpointAuthMethod;
  const secretMethod = method === 'client_secret_basic' || method === 'client_secret_post';
  const keyMethod = method === 'private_key_jwt';
  // The credentials of another method than the registered one are not read.
  const hash = params.client?.clientSecretHash;
  const hasHash = !keyMethod && typeof hash === 'string' && hash.length > 0;
  const jwks = params.client?.jwks;
  const hasJwks = !secretMethod && hasKeySet(params.client);

  // --- private_key_jwt (RFC 7521/7523): takes precedence when presented. --- //
  if (typeof params.assertion === 'string' && params.assertion.length > 0) {
    if (params.assertionType !== CLIENT_ASSERTION_TYPE) return ASSERTION_FAIL;
    if (secretMethod) {
      logServerWarning('client ' + params.clientId + ': client assertion refused: the client is registered for ' + method);
      return ASSERTION_FAIL;
    }
    if (!hasJwks) return ASSERTION_FAIL; // no keys on file: uniform, no oracle
    if (params.platform == null || typeof params.clientId !== 'string' || params.clientId.length === 0) {
      return ASSERTION_FAIL;
    }
    const algs = params.client?.tokenEndpointAuthSigningAlgs;
    const jwksUri = jwks != null && Array.isArray(jwks.keys) && jwks.keys.length > 0
      ? null
      : params.client?.jwksUri as string;
    // A metadata-document client is known by its URL on the wire: its
    // assertions name it (`iss` = `sub` = the URL); the request's client id
    // is its row key, under which the jti is burnt.
    const assertedAs: string = params.client?.origin === 'metadata-document' && typeof params.client.metadataUrl === 'string'
      ? params.client.metadataUrl
      : params.clientId as string;
    try {
      const verifyWith = async (keys: { keys: unknown[] }) => await verifyClientAssertion(params.assertion, {
        clientId: assertedAs,
        jwks: keys,
        allowedAlgs: Array.isArray(algs) ? algs.filter((a): a is string => typeof a === 'string') : undefined,
        expectedAudiences: params.expectedAudiences ?? [],
        registeredJwksUri: typeof params.client?.jwksUri === 'string' ? params.client.jwksUri : null,
        now: params.now,
      });
      let verified;
      if (jwksUri == null) {
        verified = await verifyWith(jwks as { keys: unknown[] });
      } else {
        const now = params.now;
        try {
          verified = await verifyWith(await getClientJwks(jwksUri, { now }));
        } catch (err: unknown) {
          // A key the cached set does not hold: the client may have rotated it in.
          if (!(err instanceof ClientAssertionError && err.unknownKid)) throw err;
          verified = await verifyWith(await getClientJwks(jwksUri, { unknownKid: true, now }));
        }
      }
      // Burn the jti for as long as the assertion is accepted (its `exp` plus
      // the clock-skew tolerance): a replay within that window fails.
      const fresh = await markClientAssertionJtiUsed(
        params.platform, params.clientId, verified.jti, verified.acceptedUntil * 1000
      );
      if (!fresh) {
        logServerWarning('client ' + params.clientId + ': client assertion refused: jti already used');
        return ASSERTION_FAIL; // replayed
      }
    } catch (err: unknown) {
      // The response stays uniform; the reason is the operator's (an unusable
      // jwks_uri is logged by its fetch, once).
      if (err instanceof ClientAssertionError) {
        logServerWarning('client ' + params.clientId + ': client assertion refused: ' + err.reason);
      } else if (!(err instanceof JwksFetchError)) {
        logServerError('client ' + params.clientId + ': client assertion check failed', err);
      }
      return ASSERTION_FAIL; // bad signature / claims: uniform
    }

    return { ok: true };
  }

  // --- No assertion presented: secret or public. --- //
  if (hasHash) {
    if (typeof params.presentedSecret !== 'string' || params.presentedSecret.length === 0) {
      return { ok: false, status: 401, error: 'invalid_client', description: 'client authentication required' };
    }
    if (!await secretMatches(params.client, params.clientId ?? '', params.presentedSecret, params.now ?? Date.now())) {
      return { ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed' };
    }
    return { ok: true };
  }
  if (hasJwks) {
    // Confidential via private_key_jwt, but no assertion was presented.
    return { ok: false, status: 401, error: 'invalid_client', description: 'client authentication required' };
  }
  if (secretMethod || keyMethod) {
    // Registered as confidential, the credential of its method missing: an
    // operator's row to repair, never a public client.
    logServerWarning('client ' + params.clientId + ': registered for ' + method + ' with no ' +
      (secretMethod ? 'client secret' : 'key set') + ' on file: client authentication refused');
    return { ok: false, status: 401, error: 'invalid_client', description: 'client authentication failed' };
  }
  return { ok: true }; // public client: PKCE only
}

/**
 * The presented secret against the secret on file, or the one the last
 * rotation replaced while its window lasts: first among this process's
 * successful checks (keyed by the stored hash, see `clientSecretCache.ts`),
 * then by bcrypt, a success being remembered. A failure is never remembered;
 * a capacity refusal is thrown as is.
 */
async function secretMatches (client: ClientAuthView, clientId: string, presented: string, now: number): Promise<boolean> {
  const hash = client!.clientSecretHash as string;
  const previous = previousSecretValid(client, now) ? client!.previousSecretHash as string : null;
  if (cachedSecretCheck(clientId, previous != null ? [hash, previous] : [hash], presented, now)) return true;
  if (await verifySecret(presented, hash)) {
    rememberSecretCheck(clientId, hash, presented, now);
    return true;
  }
  if (previous != null && await verifySecret(presented, previous)) {
    rememberSecretCheck(clientId, previous, presented, now, client!.previousSecretExpiresAt as number);
    return true;
  }
  return false;
}

function base64url (buf: Buffer): string {
  return buf.toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}
