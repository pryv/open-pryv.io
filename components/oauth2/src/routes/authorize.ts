/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `GET` / `POST /oauth2/authorize` handler.
 *
 * Validates the OAuth client's request, looks up the client metadata,
 * exact-matches the presented `redirect_uri` against the registered
 * set (with loopback-port carve-out per RFC 8252), and either:
 *   - Redirects to the consent UI (signed-state in URL parameter) on
 *     success, or
 *   - Renders an HTML 400 if the client is unknown or not active, or
 *     `redirect_uri` is invalid (open-redirector defense: never bounce the
 *     user-agent to an unverified URL), or
 *   - Redirects to the verified `redirect_uri` with an RFC 6749 error
 *     enum + the client's `state` + `iss` parameter (RFC 9207) for
 *     other validation failures.
 *
 * Cross-core routing (multi-core deployments): /oauth2/authorize runs on
 * whichever core received the request (the client lookup reads the
 * cluster-wide PlatformDB). The issuer is per core, and nothing is
 * forwarded between cores: the code and refresh exchanges at
 * /oauth2/token must reach the core that issued them (another core
 * answers `invalid_grant`, see grants/authorization_code.ts).
 */

import { createRequire } from 'node:module';

import type { Request, Response } from 'express';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ParsedScope } from '../scopeRegistry.ts';
import type { OAuthClient } from '../storage.ts';
import { MAX_RESOURCE_BYTES, isValidResource, matchAudience, sameResource, withinResourceCap } from '../resourceIndicator.ts';
import type { PerUserIssuerOf } from '../perUserIssuer.ts';
import { requestIssuer, urlHost } from '../perUserIssuer.ts';
import type { VerifiedLaunch } from '../launchState.ts';
import { MAX_LAUNCH_BYTES, LAUNCH_DESCRIPTION_LENGTH, launchAad, sealLaunch, launchIdOf, launchContextOf } from '../launchState.ts';
import { hasVerifyLaunch, runVerifyLaunch, toClientView } from '../extension.ts';
const require = createRequire(import.meta.url);

// Kept on the require shim: converting these to typed ESM imports surfaces
// pre-existing cross-module type gaps (the cmc ParsedScope extension, nullable
// offer.capabilityId) that belong to the TS-migration track, not here.
const { getClient, validateRedirectUri, isRegistryClient, clientUnavailable } = require('../clientRegistry.ts');
const { resolveRequestedScope } = require('../scopeGrammar.ts');
const { mapError } = require('../errorMap.ts');
const { parseScopes, ScopeParseError } = require('../scopeRegistry.ts');
const { signState, stateKeyFromConfig } = require('../signedState.ts');
const { hasSigningKeys } = require('../signingKeys.ts');
const { isNonceUsed, isLaunchUsed } = require('../storage.ts');
const { audit } = require('../audit.ts');
const { resolveOffer, OfferResolveError } = require('../offerResolver.ts');
const { resolveMetadataClient, metadataHostOf } = require('../clientMetadata.ts');
const { clientMetadataDocumentsOn } = require('../clientMetadataConfig.ts');
const { isMetadataClientKey } = require('../clientMetadataId.ts');
const { clientPolicy, scopeTemplateRefusal } = require('../clientValidation.ts');

/** An S256 code_challenge: base64url (no padding) of a SHA-256 digest. */
const PKCE_S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** Upper bound on the `scope` parameter, in bytes (UTF-8). */
export const MAX_SCOPE_BYTES = 8192;

/** Shape of the inputs the host app injects. */
export type AuthorizeDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB; // raw PlatformDB
  /** Test seam for the cmc offer read (defaults to the guarded peerFetch). */
  offerFetch?: typeof fetch;
  /** Whether a consent offer's URL may be read (`cmc.allowedPeerHosts`); absent: always. */
  offerUrlAllowed?: (url: string) => boolean;
  /** The per-user issuer of a request on an account's host (`oauth:perUserIssuer`). */
  perUserIssuerOf?: PerUserIssuerOf;
};

/** Express-style handler factory. */
export function handleAuthorize (deps: AuthorizeDeps) {
  return async function authorize (req: Request, res: Response): Promise<void> {
    // The issuer of this request: on an account's own host with
    // `oauth:perUserIssuer` on, that host's issuer (named in the state, `iss`
    // and `pryvApi`), else the configured one.
    const { issuer, perUser } = await requestIssuer(deps.config, deps.perUserIssuerOf, req);
    if (!issuer) return sendServerError(res, 'service:api not configured');
    const consentUrl = String(deps.config.get('oauth:consentUrl') ?? '').replace(/\/$/, '');
    if (!consentUrl) return sendServerError(res, 'oauth:consentUrl not configured');
    const stateKey = stateKeyFromConfig(deps.config);
    if (!stateKey) return sendServerError(res, 'oauth:stateKey not configured');

    // GET reads the query, POST a form body (OpenID Connect Core §3.1.2.1).
    // A parameter given twice (or a structured value) is refused on both,
    // before anything else (RFC 6749 §3.1).
    if (req.method === 'POST') {
      const contentType = String(req.headers?.['content-type'] ?? '');
      if (!/^application\/x-www-form-urlencoded\b/i.test(contentType)) {
        return sendHtmlError(res, 400, 'The authorization request must be form-encoded.');
      }
    }
    const raw = ((req.method === 'POST' ? req.body : req.query) ?? {}) as Record<string, unknown>;
    const repeated = Object.keys(raw).filter((k) => raw[k] != null && typeof raw[k] !== 'string');
    if (repeated.length > 0) {
      return sendHtmlError(res, 400, 'Parameter(s) given more than once: ' + repeated.join(', '));
    }
    const q = raw as Record<string, string | undefined>;

    // 1. Parameter shape: these MUST be present before we can do anything
    //    useful, including building an error redirect.
    if (!isNonEmptyString(q.client_id)) {
      return sendHtmlError(res, 400, 'Missing client_id parameter.');
    }
    if (!isNonEmptyString(q.redirect_uri)) {
      return sendHtmlError(res, 400, 'Missing redirect_uri parameter.');
    }

    // 2. Look up the client + validate redirect_uri BEFORE redirecting
    //    anywhere. An invalid redirect_uri renders HTML 400; we never
    //    bounce the user-agent to an unverified URL (open-redirector
    //    defense).
    // A client metadata document URL (when this core accepts them): the
    // row is read, or fetched and written, before anything else; a refusal
    // says why (URL rules) or only that the document is unusable.
    // Such a client is named by its URL only: its stored key (`url~…`) is no
    // client_id here, or it would skip the URL rules, the host policy and
    // the document's freshness.
    let found: OAuthClient | null;
    if (isMetadataClientKey(q.client_id)) {
      found = null;
    } else if (clientMetadataDocumentsOn(deps.config) && /^https?:\/\//i.test(String(q.client_id))) {
      const resolved = await resolveMetadataClient({ platform: deps.platform, config: deps.config }, String(q.client_id));
      if (!resolved.ok) return sendHtmlError(res, 400, resolved.message);
      found = resolved.client;
    } else {
      found = await getClient(deps.platform, q.client_id);
    }
    if (found == null) {
      return sendHtmlError(res, 400, `Unknown client_id: ${q.client_id}`);
    }
    const client: OAuthClient = found;
    // Suspended or under review: no redirect at all. Under review, the
    // registered redirect URIs may be the very change awaiting approval, so
    // nothing may bounce the user-agent there (not even an error).
    const notActive = clientUnavailable(client, null);
    if (notActive != null) {
      return sendHtmlError(res, 400, notActive.description);
    }
    if (!validateRedirectUri(client.redirectUris, q.redirect_uri)) {
      return sendHtmlError(res, 400,
        'redirect_uri does not match any registered URI for this client.');
    }

    // From here on, errors redirect the user-agent back to the
    // VALIDATED redirect_uri with an RFC 6749 error enum + state + iss.
    const state = isNonEmptyString(q.state) ? String(q.state) : '';
    const redirectError = (errorEnum: string, description?: string): void => {
      sendErrorRedirect(res, String(q.redirect_uri), errorEnum, state, issuer, description);
    };

    if (q.response_type !== 'code') {
      return redirectError('unsupported_response_type', 'only response_type=code is supported');
    }
    if (!isNonEmptyString(q.code_challenge)) {
      return redirectError('invalid_request', 'PKCE code_challenge is required');
    }
    if (q.code_challenge_method !== 'S256') {
      return redirectError('invalid_request', 'PKCE code_challenge_method must be S256');
    }
    // An S256 challenge is the base64url SHA-256 of the verifier, unpadded:
    // exactly 43 characters (RFC 7636 §4.2).
    if (!PKCE_S256_CHALLENGE_RE.test(String(q.code_challenge))) {
      return redirectError('invalid_request', 'PKCE code_challenge must be 43 base64url characters (S256)');
    }
    if (!isNonEmptyString(q.state)) {
      return redirectError('invalid_request', 'state parameter is required (CSRF defense)');
    }
    // Not served in this core's region (the status was checked above).
    const unavailable = clientUnavailable(client, deps.config);
    if (unavailable != null) {
      return redirectError('unauthorized_client', unavailable.description);
    }
    // Every scope token travels in the signed state and the consent redirect.
    if (typeof q.scope === 'string' && Buffer.byteLength(q.scope, 'utf8') > MAX_SCOPE_BYTES) {
      return redirectError('invalid_scope', `scope is longer than ${MAX_SCOPE_BYTES} bytes`);
    }

    // Resource indicator: `aud`, or its RFC 8707 spelling `resource`, names
    // the one resource server the authorization is for. Both given must name
    // the same one (trailing slash ignored). A client registered with a list
    // of audiences must name one of them (a per-user one names each
    // account's own address); any other client may name one that
    // is well-formed. Every audience refusal is `invalid_target` (RFC 8707
    // § 2), and its description never lists the registered audiences.
    const listed: string[] | null = Array.isArray(client.allowedAudiences) && client.allowedAudiences.length > 0
      ? client.allowedAudiences
      : null;
    const notListed = (name: string): void =>
      redirectError('invalid_target', `${name} is not a resource this client may access`);
    const malformed = (name: string): void =>
      redirectError('invalid_target', `${name} must be an absolute https URL without fragment or user ` +
        `information (http on a loopback host only), at most ${MAX_RESOURCE_BYTES} bytes`);
    const audParam = isNonEmptyString(q.aud) ? String(q.aud) : undefined;
    const resourceParam = isNonEmptyString(q.resource) ? String(q.resource) : undefined;
    // Bounded before any comparison: the value is client input.
    for (const [name, value] of [['aud', audParam], ['resource', resourceParam]] as const) {
      if (value != null && !withinResourceCap(value, listed ?? [])) {
        return listed != null ? notListed(name) : malformed(name);
      }
    }
    if (audParam != null && resourceParam != null && !sameResource(audParam, resourceParam)) {
      return redirectError('invalid_request', 'aud and resource name different resources');
    }
    const requested = resourceParam ?? audParam;
    const requestedName = resourceParam != null ? 'resource' : 'aud';
    let audience: string | undefined;
    if (listed != null) {
      if (requested == null) {
        return redirectError('invalid_target', 'aud or resource is required for this client');
      }
      // An exact entry, or a per-user one instantiated with the value's label
      // (its shape only: the account is known, and bound, at consent).
      audience = matchAudience(requested, listed)?.audience;
      if (audience == null) return notListed(requestedName);
    } else if (requested != null) {
      if (!isValidResource(requested)) return malformed(requestedName);
      audience = requested;
    }
    // A per-user issuer serves its own address only: the resource must be on
    // the issuer's host (the consent then binds that address to the account).
    if (perUser != null && requested != null && urlHost(requested) !== urlHost(perUser.issuer)) {
      return redirectError('invalid_target', `${requestedName} must be on this issuer's host`);
    }

    // The operator's policy for a client of this level (`oauth.clientRegistration
    // .levels`), and a developer's client while the mode is curated: refused
    // here; `testers` and `maxGrants` are decided at the consent, once the
    // account is known.
    const { validation, policy, refused: policyRefused } = await clientPolicy(deps.platform, deps.config, client);
    if (policyRefused != null) {
      await audit('oauth.consent.refused', { clientId: client.clientId, reason: policyRefused.reason, validationLevel: validation.level });
      return redirectError('unauthorized_client', policyRefused.description);
    }

    if (isRegistryClient(client)) {
      return authorizeRegistryClient();
    }

    // Scope validation: must parse cleanly through the registered
    // namespace parsers, and the resulting tokens must be a subset of
    // the client's registered scope set.
    const scopeStr = isNonEmptyString(q.scope) ? String(q.scope) : '';
    let parsedScopes;
    try {
      parsedScopes = parseScopes(scopeStr);
    } catch (e: unknown) {
      if (e instanceof ScopeParseError) {
        return redirectError('invalid_scope', (e as Error).message);
      }
      throw e;
    }
    const requestedScopeTokens = parsedScopes.map((s: ParsedScope) => s.raw);
    const registered = new Set<string>(client.scope ?? []);
    const unrecognised = requestedScopeTokens.filter((t: string) => !registered.has(t));
    if (unrecognised.length > 0) {
      return redirectError('invalid_scope',
        `client is not registered for scope(s): ${unrecognised.join(' ')}`);
    }

    // Every authorization-code grant goes through an explicit granular
    // permission set: scope MUST be exactly one cmc:<offer-name>
    // reference (no coarse wildcard scopes exist; a request mixing or
    // multiplying refs has no coherent grant semantics).
    const cmcScopes = parsedScopes.filter((s: ParsedScope) => s.namespace === 'cmc');
    if (cmcScopes.length !== 1 || parsedScopes.length !== 1) {
      return redirectError('invalid_scope',
        'scope must be exactly one cmc:<offer-name> consent-offer reference');
    }

    // Resolve the referenced offer (a scope without its map entry is
    // refused): its granular permissions + consent texts travel
    // to the consent UI inside the signed state, so accept-time
    // minting can only use what the server itself resolved here.
    let offer = null;
    {
      const offerName = cmcScopes[0].offerName;
      const offerRef = client.cmcOffers?.[offerName];
      if (offerRef == null) {
        return redirectError('invalid_scope',
          `client has no registered offer named "${offerName}"`);
      }
      if (deps.offerUrlAllowed != null && !deps.offerUrlAllowed(offerRef.capabilityUrl)) {
        return redirectError('invalid_scope',
          `offer "${offerName}" is on a platform this one does not exchange with`);
      }
      try {
        offer = await resolveOffer({
          offerName,
          capabilityUrl: offerRef.capabilityUrl,
          deps: { fetch: deps.offerFetch },
        });
      } catch (e: unknown) {
        if (e instanceof OfferResolveError) {
          return redirectError('invalid_scope', (e as Error).message);
        }
        throw e;
      }
    }

    // All good: emit consent.shown audit, sign the state, redirect to
    // the consent UI.
    await audit('oauth.consent.shown', {
      clientId: client.clientId,
      requestedScope: requestedScopeTokens,
      ...(offer != null ? { offerName: offer.offerName, offerCapabilityId: offer.capabilityId } : {}),
    });

    const signed = signState(stateKey, {
      clientId: client.clientId,
      redirectUri: q.redirect_uri,
      state,
      codeChallenge: q.code_challenge,
      codeChallengeMethod: 'S256',
      scope: requestedScopeTokens,
      userIdHint: isNonEmptyString(q.login_hint) ? String(q.login_hint) : undefined,
      ...(offer != null ? { offer } : {}),
      ...(audience != null ? { audience } : {}),
      ...(perUser != null ? { issuer } : {}),
    });
    return redirectToConsent(signed);

    // Registry client: the whole scope string goes to the extension's
    // grammar; the synthesised offer is NOT put in the state (its size is
    // unbounded), only its digest: /accept and the consent UI re-derive it.
    async function authorizeRegistryClient (): Promise<void> {
      // OpenID Connect nonce: opaque to the core, bounded (it rides in the
      // signed state), bound to the code and echoed in the id_token.
      const nonce = q.nonce;
      if (nonce != null && (!isNonEmptyString(nonce) || nonce.length > MAX_NONCE_LENGTH)) {
        return redirectError('invalid_request', `nonce must be 1 to ${MAX_NONCE_LENGTH} characters`);
      }
      // Launch context: only when the extension verifies launches (without
      // the hook the parameter is ignored, as any unknown one). Verified
      // before the scope (the grammar's parse gets the answer); the burn is
      // read here and written at the consent.
      let launch: VerifiedLaunch | null = null;
      if (q.launch !== undefined && hasVerifyLaunch()) {
        const value = String(q.launch);
        if (value.length === 0 || Buffer.byteLength(value, 'utf8') > MAX_LAUNCH_BYTES) {
          return redirectError('invalid_request', `launch must be 1 to ${MAX_LAUNCH_BYTES} bytes`);
        }
        let verified: Awaited<ReturnType<typeof runVerifyLaunch>>;
        try {
          verified = await runVerifyLaunch({ launch: value, client: toClientView(client), issuer });
        } catch {
          // Logged by runVerifyLaunch: fail closed, as the other hooks.
          return redirectError('server_error', 'the launch could not be verified');
        }
        if (!verified.ok) {
          await audit('oauth.consent.refused', { clientId: client.clientId, reason: 'launch-refused' });
          return redirectError('invalid_request', verified.description.slice(0, LAUNCH_DESCRIPTION_LENGTH));
        }
        launch = verified.launch;
        if (await isLaunchUsed(deps.platform, launch.burnId)) {
          await audit('oauth.consent.refused', { clientId: client.clientId, reason: 'launch-used', launchId: launchIdOf(launch.burnId) });
          return redirectError('invalid_request', 'launch already used');
        }
      }
      const resolved = resolveRequestedScope(client, isNonEmptyString(q.scope) ? String(q.scope) : '',
        { oidcEnabled: hasSigningKeys(deps.config), ...(launch != null ? { launch: launchContextOf(launch) } : {}) });
      if (!resolved.ok) return redirectError('invalid_scope', resolved.description);
      // The scope template of the client's level, on top of its own maximum
      // set: checked on the permissions resolved for this client.
      const outsideTemplate = scopeTemplateRefusal(validation.level, policy.scopeTemplate, resolved.offer.permissions);
      if (outsideTemplate != null) {
        await audit('oauth.consent.refused', {
          clientId: client.clientId, requestedScope: resolved.requested, reason: 'client-scope-template', validationLevel: validation.level,
        });
        return redirectError('invalid_scope', outsideTemplate);
      }
      // A nonce already used in an id_token for this client is refused here,
      // before the user is asked; the code exchange burns it (race-safe).
      const oidcNonce = resolved.coreTokens.includes('openid') && nonce != null ? nonce : undefined;
      if (oidcNonce != null && await isNonceUsed(deps.platform, client.clientId, oidcNonce)) {
        return redirectError('invalid_request', 'nonce already used');
      }

      await audit('oauth.consent.shown', {
        clientId: client.clientId,
        requestedScope: resolved.requested,
        offerKind: 'synthesised',
        ...(client.origin === 'metadata-document'
          ? { metadataUrl: client.metadataUrl, metadataHost: metadataHostOf(client.metadataUrl).metadataHost }
          : {}),
        // Never the context nor the burn id.
        ...(launch != null ? { launch: true, launchId: launchIdOf(launch.burnId) } : {}),
      });
      const signed = signState(stateKey, {
        clientId: client.clientId,
        redirectUri: String(q.redirect_uri),
        state,
        codeChallenge: String(q.code_challenge),
        codeChallengeMethod: 'S256',
        scope: resolved.requested,
        userIdHint: isNonEmptyString(q.login_hint) ? String(q.login_hint) : undefined,
        offerRef: { kind: 'synthesised', digest: resolved.digest },
        ...(audience != null ? { audience } : {}),
        ...(oidcNonce != null ? { nonce: oidcNonce } : {}),
        ...(perUser != null ? { issuer } : {}),
        // Sealed: the state is readable by the user-agent and the app.
        ...(launch != null ? { launch: { enc: sealLaunch(stateKey, launchAad(client.clientId, String(q.code_challenge)), launch) } } : {}),
      });
      return redirectToConsent(signed);
    }

    // Pass the API endpoint to the consent UI as `pryvApi` so the UI
    // can target /oauth2/authorize/accept + /refuse without needing
    // its own config (operators can serve the consent UI from anywhere).
    function redirectToConsent (signed: string): void {
      const sep = consentUrl.indexOf('?') >= 0 ? '&' : '?';
      const consentRedirect = consentUrl + sep +
        'state=' + encodeURIComponent(signed) +
        '&pryvApi=' + encodeURIComponent(issuer);
      res.statusCode = 302;
      res.setHeader('Location', consentRedirect);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.end();
    }
  };
}

/** Upper bound on the OpenID Connect `nonce` (it rides in the signed state). */
const MAX_NONCE_LENGTH = 512;

function isNonEmptyString (v: unknown): boolean {
  return typeof v === 'string' && v.length > 0;
}

function escapeHtml (s: unknown): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sendHtmlError (res: Response, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  // A page of the authorization server is never framed (clickjacking). The
  // page loads nothing, so `default-src 'none'` costs nothing and neutralises
  // any markup that would get in; its URL carries the client_id and never
  // leaves as a referrer.
  // X-Content-Type-Options comes from the API's express app, like every answer.
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end('<!DOCTYPE html><html><head><title>OAuth error</title></head>' +
    `<body><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></body></html>`);
}

function sendServerError (res: Response, reason: string): void {
  res.statusCode = 500;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: 'server_error', error_description: reason }));
}

function sendErrorRedirect (
  res: Response,
  redirectUri: string,
  errorEnum: string,
  state: string,
  issuer: string,
  description?: string
): void {
  const sep = redirectUri.indexOf('?') >= 0 ? '&' : '?';
  let url = redirectUri + sep + 'error=' + encodeURIComponent(errorEnum);
  if (description) url += '&error_description=' + encodeURIComponent(description);
  if (state) url += '&state=' + encodeURIComponent(state);
  url += '&iss=' + encodeURIComponent(issuer);
  res.statusCode = 302;
  res.setHeader('Location', url);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

// `mapError` (Pryv `error.id` to RFC 6749 enums) is re-exported from here;
// the package index exports it too.
export { mapError };
