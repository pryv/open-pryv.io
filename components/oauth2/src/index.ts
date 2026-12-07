/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 component: public entry point.
 *
 * Re-exports the substrate: scope registry, scope grammar, extension
 * contract, error map, client registry, storage, JWK Set helpers, signing
 * keys, well-known handler, audit helper, WWW-Authenticate builder, and the
 * routes barrel consumed by api-server's boot pipeline.
 */

import * as scopeRegistry from './scopeRegistry.ts';
import * as errorMap from './errorMap.ts';
import * as clientRegistry from './clientRegistry.ts';
import * as wellKnown from './wellKnown.ts';
import * as audit from './audit.ts';
import * as routes from './routes.ts';
import * as wwwAuthenticate from './wwwAuthenticate.ts';
import * as storage from './storage.ts';
import * as jwks from './jwks.ts';
import * as extension from './extension.ts';
import * as scopeGrammar from './scopeGrammar.ts';
import * as signingKeys from './signingKeys.ts';

export {
  scopeGrammar,
  signingKeys,
  scopeRegistry,
  errorMap,
  clientRegistry,
  wellKnown,
  audit,
  routes,
  wwwAuthenticate,
  storage,
  jwks,
  extension,
};

// Convenience top-level re-exports: the most-frequently-used surface.
export const {
  registerScopeParser,
  parseScopes,
  listNamespaces,
  ScopeParseError,
} = scopeRegistry;

export const {
  mapError,
  buildErrorResponse,
} = errorMap;

export const {
  getClient,
  validateRedirectUri,
  persistClient,
  removeClient,
  listClientIds,
} = clientRegistry;

export const {
  buildDiscoveryDocument,
  handleWellKnown,
} = wellKnown;

// Operator DPoP-key revoke tombstones and the keys seen per client: direct
// storage fns (no wrapping logic, unlike client persist/remove which the
// clientRegistry decorates). Consumed by bin/oauth-client.js (revoke-key /
// unrevoke-key / list-revoked-keys / list-keys).
export const {
  revokeDpopKey,
  unrevokeDpopKey,
  listRevokedDpopKeys,
  listDpopKeysSeen,
} = storage;

// Public JWK Set helpers: validation (registration write path) + RFC 7638
// thumbprint summary (operator `show`/`list` never print full key material).
export const {
  validatePublicJwkSet,
  computeThumbprint,
} = jwks;

export const { audit: emitAudit } = audit;

export const { registerRoutes } = routes;

export const {
  WWW_AUTHENTICATE_BEARER,
} = wwwAuthenticate;
