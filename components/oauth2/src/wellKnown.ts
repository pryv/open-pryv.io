/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: RFC 8414 `.well-known/oauth-authorization-server` and OpenID
 * Connect discovery documents.
 *
 * `issuer` + endpoints derive from the operator's `oauth.issuer` /
 * topology config (or, with `oauth:perUserIssuer` on, the account's own
 * host: see perUserIssuer.ts); operators MUST keep `oauth.*` in sync across
 * cores.
 *
 * Multi-core routing contract: `/oauth2/authorize`, `/accept`, and the
 * code-grant `/token` all derive from this `issuer`. `/accept` (mints the
 * access) and the refresh grant (re-mints) both touch the user's HOME-CORE
 * per-user storage and cannot run cross-core, and nothing on `/oauth2/*`
 * forwards a request to another core (a consent for an account of another
 * core answers 421 `wrong_core`, see wrongCore.ts). So for a given user's
 * flow the `issuer` MUST resolve to that user's home core: a bare load
 * balancer spraying across cores cannot serve the login/accept step. The
 * code-grant `/token` is bound
 * to the same core: the code row carries the access id and the issuing
 * `coreId`, never the token, so only the core that ran /accept can read the
 * access back, and another core answers `invalid_grant`. A true shared-LB
 * issuer would require username-aware routing at the LB, which is a
 * deployment concern, not a server change.
 */

import type { Request, Response } from 'express';
import { CLIENT_ASSERTION_ALGS } from './jwks.ts';
import { logServerError } from './serverLog.ts';

/**
 * Inputs the discovery doc needs from the surrounding config. The
 * caller (routes.ts) supplies these; the doc is otherwise static
 * for a given deployment.
 */
export type DiscoveryConfig = {
  /** The issuer the document is served for (issuer.ts, or a per-user issuer), e.g. `https://reg.pryv.me`. */
  issuer: string;
  /** The `scopes_supported` list, already rendered (`cmc:*` etc., plus the extension's and core tokens). */
  scopesSupported: string[];
  /** Grant types advertised (`oauth:grantTypesSupported`); default `authorization_code` only. */
  grantTypesSupported?: string[];
  /** OpenID Connect is on (a signing key is configured): the JWK Set is published. */
  oidc?: boolean;
  /** Claims an id_token may carry beyond the core's (the extension's `claimsSupported`). */
  claimsSupported?: string[];
  /** `/oauth2/introspect` is mounted (RFC 7662). */
  introspection?: boolean;
  /** `/oauth2/revoke` is mounted (RFC 7009). */
  revocation?: boolean;
  /** An https URL is accepted as `client_id` (client metadata documents). */
  clientMetadataDocuments?: boolean;
};

/** The id_token claims the core itself sets. */
export const CORE_ID_TOKEN_CLAIMS = ['iss', 'sub', 'aud', 'azp', 'exp', 'iat', 'auth_time', 'nonce'];

/**
 * Build the RFC 8414 doc as a plain JSON-serializable object.
 */
export function buildDiscoveryDocument (cfg: DiscoveryConfig): Record<string, unknown> {
  const issuer = trimTrailingSlash(cfg.issuer);
  return {
    issuer,
    authorization_endpoint: issuer + '/oauth2/authorize',
    token_endpoint: issuer + '/oauth2/token',
    scopes_supported: cfg.scopesSupported,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: cfg.grantTypesSupported ?? ['authorization_code'],
    // A client with a secret may send it as Basic or in the form body.
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'private_key_jwt', 'none'],
    // RFC 8414 §2: JWS algorithms accepted for a `private_key_jwt`
    // client-authentication assertion, each bound to one key type.
    token_endpoint_auth_signing_alg_values_supported: [...CLIENT_ASSERTION_ALGS],
    code_challenge_methods_supported: ['S256'],
    // Per RFC 9700 §2.1: no plain, no implicit, no RoPC.
    // PKCE is mandatory for all clients.
    // RFC 9207: iss parameter in authorization response.
    authorization_response_iss_parameter_supported: true,
    // RFC 9449 §5.1: DPoP proof signing algorithms the server accepts.
    // A client that presents a DPoP proof on /oauth2/token receives a
    // sender-constrained (DPoP) token; omitting it yields a Bearer token.
    dpop_signing_alg_values_supported: ['ES256'],
    ...(cfg.oidc === true ? { jwks_uri: issuer + '/oauth2/jwks' } : {}),
    // Introspection is for confidential clients only (no `none`, see introspection.ts).
    ...(cfg.introspection === true
      ? {
          introspection_endpoint: issuer + '/oauth2/introspect',
          introspection_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'private_key_jwt'],
        }
      : {}),
    ...(cfg.revocation === true
      ? {
          revocation_endpoint: issuer + '/oauth2/revoke',
          revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'private_key_jwt', 'none'],
        }
      : {}),
    // A client may name itself by the https URL of its client metadata
    // document (`oauth.clientMetadataDocuments.mode` allowList or any).
    ...(cfg.clientMetadataDocuments === true ? { client_id_metadata_document_supported: true } : {}),
    // Cache headers + non-standard `apiEndpoint` extension are
    // implementation details, not advertised in the discovery doc.
  };
}

/**
 * The OpenID Connect discovery document (`/.well-known/openid-configuration`):
 * the RFC 8414 document plus the OpenID Connect members. Subject types:
 * `public` (the user's stable internal id) and `pairwise` (the alias of the
 * user's grant for the client, one per user and client).
 */
export function buildOpenIdConfiguration (cfg: DiscoveryConfig): Record<string, unknown> {
  return {
    ...buildDiscoveryDocument({ ...cfg, oidc: true }),
    subject_types_supported: ['public', 'pairwise'],
    id_token_signing_alg_values_supported: ['RS256'],
    claims_supported: [...new Set([...CORE_ID_TOKEN_CLAIMS, ...(cfg.claimsSupported ?? [])])],
  };
}

/**
 * Express-style handler serving a JSON document built per request (the
 * builder is cheap and reads live configuration); a null document is a 404
 * (e.g. the OpenID Connect documents while no signing key is configured).
 * Same headers as the discovery document.
 */
export function handleJsonDocument (
  build: (req: Request) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
  opts: { varyByHost?: () => boolean } = {}
) {
  return function (req: Request, res: Response): void | Promise<void> {
    const built = build(req);
    if (!(built instanceof Promise)) return send(res, built);
    return built.then((doc) => send(res, doc), (err: unknown) => {
      logServerError('OAuth2 document failed: ' + (req?.path ?? ''), err);
      if (res.headersSent) return;
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ error: 'server_error', error_description: 'internal error' }));
    });
  };

  function send (res: Response, doc: Record<string, unknown> | null): void {
    // A document that depends on the request's host (a per-user issuer) is
    // cached per host.
    if (opts.varyByHost?.() === true) res.vary('Host').vary('X-Forwarded-Host');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (doc == null) {
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found', error_description: 'not available on this server' }));
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.statusCode = 200;
    res.end(JSON.stringify(doc));
  }
}

/**
 * Express-style handler serving a static RFC 8414 document built once from
 * `cfg`; emits `application/json` with a short cache (5 minutes: the
 * discovery doc can change on config update; not frequent but not infinite
 * either). Exported by the component; `registerRoutes` serves the live
 * documents through `handleJsonDocument` instead.
 */
export function handleWellKnown (cfg: DiscoveryConfig) {
  const doc = buildDiscoveryDocument(cfg);
  const body = JSON.stringify(doc);
  return function (req: Request, res: Response): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    // CORS: allow all origins (PKCE
    // is the defence). Same policy as Google/Auth0/Okta.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.statusCode = 200;
    res.end(body);
  };
}

function trimTrailingSlash (url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}
