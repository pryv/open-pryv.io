/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: Express route mount barrel.
 *
 * Called by `components/api-server` at boot:
 *   import * as oauth2 from 'oauth2';
 *   oauth2.registerRoutes(app, { platform, config });
 *
 * If no issuer can be derived from the configuration (`oauth:issuer`,
 * `dnsLess:publicUrl` or `service:api`, see issuer.ts), the OAuth surface is
 * skipped with a single warn log and the host app boots normally. This lets
 * deployments that do not yet enable OAuth (and the test matrix) load this
 * module without any extra config wiring.
 */

import { createRequire } from 'node:module';

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { AuthCodeAccessResolver, AuthCodeAccessRevoker, UsernameResolver, GrantSubjectResolver } from './grants/authorization_code.ts';
import type { OAuthExtension } from './extension.ts';
import type { RevokeChain, RetireSession } from './grants/refresh_token.ts';
import type { IntrospectAccess, AccountSuspendedCheck } from './introspection.ts';
import type { RevokeSession } from './revocation.ts';
import type { ReadSubjectSession, IssueDerivedSession } from './grants/token_exchange.ts';
import type { AccessExchangeGlue } from './routes/token.ts';
import type { BoundClientCredentialsGlue } from './grants/bound_client_credentials.ts';
import type { PlatformRoutedLabel } from './audienceAccount.ts';
import type { PerUserIssuerOf } from './perUserIssuer.ts';
import { perUserIssuerOn, requestIssuer } from './perUserIssuer.ts';
import { handleIntrospect } from './introspection.ts';
import { handleRevoke } from './revocation.ts';
import { clientMetadataDocumentsOn } from './clientMetadataConfig.ts';
import { checkClientMetadataTemplate } from './registryBootCheck.ts';
import { checkClientRegistrationAtBoot } from './clientValidation.ts';
import { configureClientSecretCache } from './clientSecretCache.ts';
import type { NextFunction, Request, Response } from 'express';
import { concurrencyLimit } from 'utils';
import { isPlatformNoAnswer } from 'storages/interfaces/platformStorage/noAnswer.ts';
const require = createRequire(import.meta.url);
const { isCapacityRefusal } = concurrencyLimit;

/** Seconds a client waits before retrying when the platform database did not answer (as the API's 503). */
const PLATFORM_NO_ANSWER_RETRY_AFTER_SECONDS = 2;

const { buildDiscoveryDocument, buildOpenIdConfiguration, handleJsonDocument } = require('./wellKnown.ts');
const { setExtension, getExtension, extensionGeneration } = require('./extension.ts');
const { loadSigningKeys, hasSigningKeys, publicJwkSet } = require('./signingKeys.ts');
const { handleOffer } = require('./routes/offer.ts');
const { handleClientsValidation } = require('./routes/clientsValidation.ts');
const { checkRegistryClients } = require('./registryBootCheck.ts');
const { listNamespaces } = require('./scopeRegistry.ts');
const { handleAuthorize } = require('./routes/authorize.ts');
const { handleAccept } = require('./routes/accept.ts');
const { handleRefuse } = require('./routes/refuse.ts');
const { handleToken } = require('./routes/token.ts');
const { corsMiddleware, OAUTH_CORS_PATHS } = require('./cors.ts');
const { issuerFromConfig } = require('./issuer.ts');
const { logServerError } = require('./serverLog.ts');
const { boundedInputProblem } = require('utils').loneSurrogates;

type RouteHandler = (req: Request, res: Response, next: NextFunction) => Promise<void> | void;

/** An RFC 6749 error answer written by `guardRoute`: JSON, never cached. */
function sendJsonError (res: Response, status: number, body: { error: string; error_description: string }): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/**
 * Wrap an async route handler so a rejection answers an error response.
 *
 * Express 4 discards the promise a handler returns: a rejection never reaches
 * an error handler and surfaces as an unhandled rejection, which ends the
 * worker process. The wrapped handler never rejects: the error is recorded on
 * the server trail and the client gets a generic `server_error` (500), or, if
 * the response was already started, the response is ended as it stands. A
 * check refused because the server's password-check slots are busy answers
 * 503 `temporarily_unavailable` with `Retry-After` instead, and so does a
 * platform database that did not answer (a leader change): nothing was decided.
 */
export function guardRoute (handler: RouteHandler): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async function guardedRoute (req: Request, res: Response, next: NextFunction): Promise<void> {
    // These routes do not go through the API call dispatcher, which refuses a
    // lone UTF-16 surrogate or a NUL character in any method call: the same
    // check, answered as the RFC 6749 malformed-request error the routes give
    // for bad input, with a fixed description in the RFC's character set (no
    // path, no value).
    const inputProblem = boundedInputProblem(req.body) ?? boundedInputProblem(req.query);
    if (inputProblem != null) {
      sendJsonError(res, 400, {
        error: 'invalid_request',
        error_description: inputProblem.kind === 'loneSurrogate'
          ? 'A parameter holds a lone UTF-16 surrogate, which is not valid Unicode text.'
          : (inputProblem.kind === 'nul'
              ? 'A parameter holds a NUL character, which cannot be stored.'
              : 'The parameters are nested too deep.')
      });
      return;
    }
    try {
      await handler(req, res, next);
    } catch (err: unknown) {
      const busy = isCapacityRefusal(err);
      if ((busy || isPlatformNoAnswer(err)) && !res.headersSent) {
        // The server's password-check slots are busy, or the platform database
        // did not answer: the client's request was not decided, so the answer
        // is "retry later", never invalid_client nor invalid_grant.
        if (!busy) logServerError('OAuth2 route: the platform database did not answer: ' + (req?.method ?? '') + ' ' + (req?.path ?? ''), err);
        try {
          res.setHeader('Retry-After', String(busy ? err.retryAfterSeconds : PLATFORM_NO_ANSWER_RETRY_AFTER_SECONDS));
          sendJsonError(res, 503, {
            error: 'temporarily_unavailable',
            error_description: busy ? 'the server is busy; retry later' : 'the platform database did not answer; retry later'
          });
        } catch (sendErr: unknown) {
          logServerError('OAuth2 route: could not send the error response', sendErr);
        }
        return;
      }
      logServerError('OAuth2 route failed: ' + (req?.method ?? '') + ' ' + (req?.path ?? ''), err);
      try {
        if (!res.headersSent) {
          sendJsonError(res, 500, { error: 'server_error', error_description: 'internal error' });
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch (sendErr: unknown) {
        logServerError('OAuth2 route: could not send the error response', sendErr);
      }
    }
  };
}

export type Deps = {
  config: { get (key: string): unknown };
  /**
   * Raw PlatformDB instance (`require('storages').platformDB`). Required
   * for the public auth flow (/oauth2/authorize, /accept, /token);
   * `.well-known` and `/oauth2/jwks` work without it.
   */
  platform?: PlatformDB;
  /**
   * Resolve a user's personal access token to a session handle, or
   * null on failure. Wired by the host app from the existing
   * personal-token validation path. Required for the flow routes (none of
   * /oauth2/authorize, /offer, /accept, /token is mounted without it).
   * May answer `{ refused: true, description }` (a valid token that may
   * not consent) or `{ wrongCore: true, coreUrl }` (the account is served
   * by another core, see wrongCore.ts).
   */
  resolveUser?: (params: { username: string; userToken: string; clientId?: string })
  => Promise<{ userId: string; username: string; [key: string]: unknown } | { refused: true; description: string } |
  { wrongCore: true; coreUrl: string } | null>;
  /**
   * Mint an app access under the resolved user. Wired by the host app
   * to api.call('accesses.create', ...) (or equivalent). Required for
   * the flow routes, like `resolveUser`.
   */
  createAccess?: (params: {
    session: { userId: string; username: string; [key: string]: unknown };
    clientId: string;
    scope: string[];
    expiresAt: number;
  }) => Promise<{ accessId: string; accessToken: string; apiEndpoint: string }>;
  /**
   * Mint a refreshed app access at /oauth2/token refresh-grant time.
   * The user is gone by then, so the host app uses the storage layer
   * directly (no user-context-auth available). The original
   * accesses.create chain ran at /accept time and already validated
   * permissions; refresh rotates credentials, never widens authority.
   * If not provided, the refresh_token grant answers 500 server_error
   * (advertised but not wired is a server fault, see routes/token.ts).
   */
  mintRefreshedAccess?: (params: {
    userId: string; username: string; clientId: string; scope: string[]; expiresAt: number;
  }) => Promise<{ accessId: string; accessToken: string; apiEndpoint: string }>;
  /**
   * Mint an app access at /oauth2/token client_credentials-grant time.
   * Storage-layer-direct (same shape as mintRefreshedAccess). Targets
   * the App account's own underlying user: no end-user involved. If
   * not provided alongside `resolveAccountUserId`, the client_credentials
   * grant answers 500 server_error (see routes/token.ts).
   */
  mintClientAccess?: (params: {
    userId: string; username: string; clientId: string; scope: string[]; expiresAt: number;
  }) => Promise<{ accessId: string; accessToken: string; apiEndpoint: string }>;
  /** Resolve the App account's username to its userId. Required for client_credentials. */
  resolveAccountUserId?: (username: string) => Promise<string | null>;
  /**
   * Collapse a refresh chain on detected reuse (refresh_token grant). Storage-
   * layer-direct: soft-deletes the durable data-grant + all live session accesses
   * for (user, client) and notifies the counterparty. If absent, reuse is still
   * detected + audited but the chain is not revoked.
   */
  revokeChain?: RevokeChain;
  /** Retire the session a refresh rotation replaces (expires after a short grace). */
  retireSession?: RetireSession;
  /**
   * Delete a session of a client on this core (RFC 7009 revocation of an
   * access token). `/oauth2/revoke` mounts only with it.
   */
  revokeSession?: RevokeSession;
  /** Re-read a session for /oauth2/introspect; the route mounts only with it. */
  introspectAccess?: IntrospectAccess;
  /**
   * Whether an account of this core is suspended before its erasure: its
   * sessions are then not refreshed nor exchanged, and introspect as inactive.
   */
  isAccountSuspended?: AccountSuspendedCheck;
  /** Public URL of a core (wrong-core answer of /introspect and /revoke); null when it has no usable one. */
  coreUrlFor?: (coreId: string) => string | null | Promise<string | null>;
  /**
   * Write the DPoP key-thumbprint binding onto the access pre-minted at
   * /accept (authorization_code + DPoP proof at /token). Storage-layer-
   * direct. If absent, a DPoP-bound code exchange answers server_error
   * (before the code is used): wire it wherever the auth flow deps are wired.
   */
  bindAccessDpop?: (params: {
    userId: string; username: string; accessId: string; clientId: string; jkt: string;
  }) => Promise<void>;
  /**
   * Read back, from this core's storage, the access pre-minted at /accept
   * (authorization_code exchange): the code row carries only its id.
   */
  resolveAccess?: AuthCodeAccessResolver;
  /** Delete an orphaned pre-minted access from this core's storage. */
  revokeAccessLocal?: AuthCodeAccessRevoker;
  /**
   * Canonical username for a user id, from this core's local users index
   * (null when absent). Code and refresh rows carry the user id only:
   * PlatformDB is replicated to every core and must not hold usernames.
   */
  resolveUsername?: UsernameResolver;
  /** Operator-installed extension (scope grammar + response hooks), or null. */
  extension?: OAuthExtension | null;
  /** Registry clients: the id the app sees for the user (see GrantSubjectResolver). */
  resolveGrantSubject?: GrantSubjectResolver;
  /**
   * Registry clients: the user's current grant for the client, read with the
   * signed-in user's context (composed consent at /offer and /accept).
   */
  readRegistryGrant?: (params: {
    session: { userId: string; username: string; [key: string]: unknown }; clientId: string; streamIds?: string[];
  }) => Promise<{ permissions: Array<Record<string, unknown>>; aliased: boolean; heldAt?: Record<string, string | null | undefined> } | null>;
  /**
   * The stored ids of the clients a signed-in account's accesses are named
   * after (`oauth-grant:<clientId>`, `oauth:<clientId>`), read with its
   * context. `/oauth2/clients/validation` mounts only with it.
   */
  listHeldClientIds?: (session: { userId: string; username: string; [key: string]: unknown }) => Promise<Iterable<string>>;
  /** Token exchange (RFC 8693): the subject session re-read on its home core. */
  readSubjectSession?: ReadSubjectSession;
  /** Token exchange: find or mint the derived session on this core. */
  issueDerivedSession?: IssueDerivedSession;
  /**
   * Token exchange of a shared access: the account a name designates, the
   * access by token there, the permission meet on the account's stream tree,
   * and the session. Absent: that subject type answers `server_error`.
   */
  accessExchange?: AccessExchangeGlue;
  /**
   * client_credentials of a registry client bound to one account: the bound
   * account's live grant, the permission meet, and the session. Absent: such
   * a client's request answers `server_error`.
   */
  boundClientCredentials?: BoundClientCredentialsGlue;
  /**
   * Whether the platform answers a host label itself (a service host, a core
   * id, a static entry, a hosted site, an issuer label): such a label never
   * names an account's address in a per-user audience. Absent: none is.
   */
  isPlatformRoutedLabel?: PlatformRoutedLabel;
  /**
   * With `oauth:perUserIssuer` on: the per-user issuer of a request on an
   * account's own host served by this core (see perUserIssuer.ts). Absent:
   * the configured issuer on every host.
   */
  perUserIssuerOf?: PerUserIssuerOf;
  /** Whether a consent offer's URL may be read (`cmc.allowedPeerHosts`); absent: always. */
  offerUrlAllowed?: (url: string) => boolean;
  /**
   * A launch bound by account name (`verifyLaunch`): the account a name
   * (username, alias, former username) designates on this core now, or null.
   * Absent: such a launch fails closed at /offer and /accept.
   */
  resolveAccountName?: (name: string) => Promise<string | null>;
};

/**
 * Mount OAuth2 routes on an Express app, once per app (a second call on the
 * same app adds a second, shadowed set of handlers). Soft-degrades to a
 * no-op when no issuer can be derived (see the file header). The public auth
 * flow routes (/oauth2/authorize, /offer, /accept, /refuse, /token) mount only
 * when their required deps (platform + resolveUser + createAccess +
 * resolveUsername) are provided.
 */
export function registerRoutes (app: { get?: Function; post?: Function; use?: Function }, deps: Deps): void {
  if (typeof app?.get !== 'function') {
    throw new Error('registerRoutes: app must be an Express-like instance');
  }

  const issuer = issuerFromConfig(deps.config);
  if (!issuer) {
    console.warn('[oauth2] no OAuth issuer can be derived from the configuration (oauth:issuer, dnsLess:publicUrl, service:api): ' +
      'OAuth routes not mounted');
    return;
  }

  // The operator's extension (if any) is installed before anything reads it.
  setExtension(deps.extension ?? null, {
    hookTimeoutMs: Number(deps.config.get('oauth:extensionHookTimeoutMs')),
  });
  // `oauth.clientRegistration`: a mode other than curated or delegated (`open`
  // included), or a malformed level policy, throws here, so the boot fails.
  checkClientRegistrationAtBoot(deps.config, deps.extension != null);
  // How long a successful client-secret check is remembered by this process
  // (0: never); a value the configuration check refuses throws here.
  configureClientSecretCache(deps.config.get('oauth:clientSecretCacheSeconds'));
  // OpenID Connect signing keys: a malformed entry throws here, so the boot
  // fails rather than the first sign-in.
  loadSigningKeys(deps.config);

  // Introspection and revocation are mounted (and advertised) only when the
  // host wires them, with the flow.
  const flowWired = deps.platform != null && typeof deps.resolveUser === 'function' &&
    typeof deps.createAccess === 'function' && typeof deps.resolveUsername === 'function';
  const introspection = flowWired && typeof deps.introspectAccess === 'function';
  const revocation = flowWired && typeof deps.revokeSession === 'function';

  // The OAuth CORS policy (any origin, no credentials) on the whole surface:
  // every answer carries it and every preflight is answered by it, including
  // the consent screen's POSTs from its own origin and the public clients'
  // token and revocation calls.
  if (typeof app.use === 'function') {
    for (const prefix of OAUTH_CORS_PATHS) app.use(prefix.replace(/\/$/, ''), corsMiddleware);
  }

  // The discovery documents follow the live configuration (signing keys) and
  // the installed extension (its advertised scopes and claims), and with
  // `oauth:perUserIssuer` on, the request's host (an account's own host names
  // its own issuer: RFC 8414 wants the document's `issuer` to be where it was
  // fetched).
  const perUserIssuer = (): boolean => deps.perUserIssuerOf != null && perUserIssuerOn(deps.config);
  function discoveryFor<T> (req: Request, build: (d: ReturnType<typeof discovery>) => T): T | Promise<T> {
    if (!perUserIssuer()) return build(discovery(issuer));
    return requestIssuer(deps.config, deps.perUserIssuerOf, req).then((r) => build(discovery(r.issuer)));
  }
  function discovery (docIssuer: string): {
    issuer: string;
    scopesSupported: string[];
    grantTypesSupported: string[];
    oidc: boolean;
    claimsSupported: string[];
    introspection: boolean;
    revocation: boolean;
    clientMetadataDocuments: boolean;
  } {
    const oidc = hasSigningKeys(deps.config);
    return {
      issuer: docIssuer,
      scopesSupported: buildScopesSupported(oidc),
      grantTypesSupported: (deps.config.get('oauth:grantTypesSupported') as string[] | undefined) ?? ['authorization_code'],
      oidc,
      claimsSupported: getExtension()?.claimsSupported ?? [],
      introspection,
      revocation,
      // Only where /oauth2/authorize is mounted to serve them.
      clientMetadataDocuments: flowWired && clientMetadataDocumentsOn(deps.config),
    };
  }

  app.get!('/.well-known/oauth-authorization-server',
    handleJsonDocument((req: Request) => discoveryFor(req, (d) => buildDiscoveryDocument(d)), { varyByHost: perUserIssuer }));
  // Mounted always, answering 404 while no signing key is configured.
  app.get!('/.well-known/openid-configuration',
    handleJsonDocument((req: Request) => discoveryFor(req, (d) => d.oidc ? buildOpenIdConfiguration(d) : null), { varyByHost: perUserIssuer }));
  app.get!('/oauth2/jwks', handleJsonDocument(() => {
    const keys = loadSigningKeys(deps.config);
    return keys.length > 0 ? publicJwkSet(keys) : null;
  }));

  if (deps.platform == null) {
    console.warn('[oauth2] platform not provided — only the discovery doc is mounted');
    return;
  }
  if (typeof deps.resolveUser !== 'function' || typeof deps.createAccess !== 'function' ||
      typeof deps.resolveUsername !== 'function') {
    console.warn('[oauth2] resolveUser / createAccess / resolveUsername not provided — /oauth2/authorize, /accept, /token not mounted');
    return;
  }

  // Every async handler goes through `guardRoute` (see there).
  const perUser = deps.perUserIssuerOf != null ? { perUserIssuerOf: deps.perUserIssuerOf } : {};
  // The platforms a consent offer may be read from (`cmc.allowedPeerHosts`).
  const offerHosts = deps.offerUrlAllowed != null ? { offerUrlAllowed: deps.offerUrlAllowed } : {};
  // A launch bound by account name is checked at /offer and /accept.
  const accountNames = deps.resolveAccountName != null ? { resolveAccountName: deps.resolveAccountName } : {};
  const authorize = guardRoute(handleAuthorize({ config: deps.config, platform: deps.platform, ...perUser, ...offerHosts }));
  app.get!('/oauth2/authorize', authorize);
  app.post!('/oauth2/authorize', authorize);

  app.post!('/oauth2/authorize/offer',
    guardRoute(handleOffer({
      config: deps.config,
      platform: deps.platform,
      resolveUser: deps.resolveUser,
      ...(deps.readRegistryGrant != null ? { readRegistryGrant: deps.readRegistryGrant } : {}),
      ...(deps.isPlatformRoutedLabel != null ? { isPlatformRoutedLabel: deps.isPlatformRoutedLabel } : {}),
      ...perUser,
      ...accountNames,
    })));

  // The current level of the apps an account granted (its account screens).
  if (typeof deps.listHeldClientIds === 'function') {
    app.post!('/oauth2/clients/validation',
      guardRoute(handleClientsValidation({
        config: deps.config,
        platform: deps.platform,
        resolveUser: deps.resolveUser,
        listHeldClientIds: deps.listHeldClientIds,
      })));
  }

  app.post!('/oauth2/authorize/accept',
    guardRoute(handleAccept({
      config: deps.config,
      platform: deps.platform,
      resolveUser: deps.resolveUser,
      createAccess: deps.createAccess,
      ...(deps.readRegistryGrant != null ? { readRegistryGrant: deps.readRegistryGrant } : {}),
      ...(deps.isPlatformRoutedLabel != null ? { isPlatformRoutedLabel: deps.isPlatformRoutedLabel } : {}),
      ...perUser,
      ...accountNames,
    })));

  app.post!('/oauth2/authorize/refuse',
    guardRoute(handleRefuse({ config: deps.config, ...perUser })));

  app.post!('/oauth2/token',
    guardRoute(handleToken({
      config: deps.config,
      platform: deps.platform,
      mintRefreshedAccess: deps.mintRefreshedAccess,
      mintClientAccess: deps.mintClientAccess,
      resolveAccountUserId: deps.resolveAccountUserId,
      revokeChain: deps.revokeChain,
      ...(deps.retireSession != null ? { retireSession: deps.retireSession } : {}),
      bindAccessDpop: deps.bindAccessDpop,
      resolveAccess: deps.resolveAccess,
      revokeAccessLocal: deps.revokeAccessLocal,
      resolveUsername: deps.resolveUsername,
      ...(deps.resolveGrantSubject != null ? { resolveGrantSubject: deps.resolveGrantSubject } : {}),
      ...(deps.readSubjectSession != null ? { readSubjectSession: deps.readSubjectSession } : {}),
      ...(deps.issueDerivedSession != null ? { issueDerivedSession: deps.issueDerivedSession } : {}),
      ...(deps.accessExchange != null ? { accessExchange: deps.accessExchange } : {}),
      ...(deps.boundClientCredentials != null ? { boundClientCredentials: deps.boundClientCredentials } : {}),
      ...(deps.coreUrlFor != null ? { coreUrlFor: deps.coreUrlFor } : {}),
      ...(deps.isPlatformRoutedLabel != null ? { isPlatformRoutedLabel: deps.isPlatformRoutedLabel } : {}),
      ...(deps.isAccountSuspended != null ? { isAccountSuspended: deps.isAccountSuspended } : {}),
      ...perUser,
    })));

  if (introspection) {
    app.post!('/oauth2/introspect',
      guardRoute(handleIntrospect({
        config: deps.config,
        platform: deps.platform,
        introspectAccess: deps.introspectAccess!,
        ...(deps.isAccountSuspended != null ? { isAccountSuspended: deps.isAccountSuspended } : {}),
        ...(deps.coreUrlFor != null ? { coreUrlFor: deps.coreUrlFor } : {}),
        ...perUser,
      })));
  }
  if (revocation) {
    // Public clients (browser apps) revoke on sign-out: same CORS as /token
    // (the surface-wide mount above).
    app.post!('/oauth2/revoke',
      guardRoute(handleRevoke({
        config: deps.config,
        platform: deps.platform,
        revokeSession: deps.revokeSession!,
        ...(deps.coreUrlFor != null ? { coreUrlFor: deps.coreUrlFor } : {}),
        ...perUser,
      })));
  }

  // Registry rows are written by the operator CLI, which does not load the
  // extension: check their maximum scope sets now, in the background. A bad
  // row is reported, never fatal (one client must not take the core down).
  checkRegistryClients(deps.platform, deps.config).catch((err: unknown) =>
    logServerError('oauth2: registry client check at boot failed', err));
  // The template of metadata-document clients, against the same grammar.
  checkClientMetadataTemplate(deps.config);
}

/**
 * Convert the live scope-parser registry into a `scopes_supported`
 * advertisement. No namespace ships a closed enum (scope tokens
 * reference per-client consent offers, `cmc:<offer-name>`, or other
 * parser-owned grammars), so each namespace advertises a wildcard
 * hint (`<namespace>:*`, informative: RFC 8414 defines no wildcard
 * form). An installed extension adds what its
 * grammar advertises, and the core tokens it serves (`openid` when this core
 * has a signing key, `offline_access`). Memoised per installed extension.
 */
const scopesMemo = new Map<string, string[]>();
function buildScopesSupported (oidc: boolean): string[] {
  const namespaces: string[] = listNamespaces();
  const key = extensionGeneration() + '|' + String(oidc) + '|' + namespaces.join(',');
  const memo = scopesMemo.get(key);
  if (memo != null) return memo;
  const out: string[] = namespaces.map((ns: string) => `${ns}:*`);
  const ext = getExtension();
  if (ext != null) {
    let advertised: unknown = [];
    try {
      advertised = ext.scopeGrammar.supported?.() ?? [];
    } catch (err: unknown) {
      logServerError(`oauth extension ${ext.name}: scopeGrammar.supported threw`, err);
    }
    if (Array.isArray(advertised)) out.push(...advertised.filter((s): s is string => typeof s === 'string'));
    if (oidc) out.push('openid');
    out.push('offline_access');
  }
  const scopes = [...new Set(out)];
  scopesMemo.clear();
  scopesMemo.set(key, scopes);
  return scopes;
}
