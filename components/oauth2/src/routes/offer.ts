/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `POST /oauth2/authorize/offer` handler.
 *
 * For a registry client the signed state carries no consent offer, only its
 * digest (the offer can hold hundreds of entries, too large for a URL). The
 * consent UI posts the state here and gets the offer plus the client's
 * display fields. The offer is re-derived from the state's scope through the
 * extension's grammar and must match the digest; the same re-derivation runs
 * at /accept, so what the user saw is what gets minted.
 *
 * Unauthenticated like /oauth2/authorize: the state's HMAC bounds it. The
 * re-derivation is memoised per request (the client version, scope and
 * digest; bounded, for the state's lifetime), so replaying one valid state
 * does not run the grammar again.
 *
 * Signed in (optional `username` + `userToken`, the owner's personal token):
 * the answer is the consent screen composed with the user's current grant
 * (`offer` entries flagged `currentlyGranted`), with `shownDigest` (to post
 * back at /accept), `currentGrant: { subjectMode } | null` and
 * `subjectChange` (plus `addressAlias` when the authorization's per-user
 * resource names one of the account's address aliases: the grant adopts
 * it, the app knows the account by that name); never memoised. A token that does not sign in answers the
 * request alone, plus `authenticated: false`; an account the platform places
 * on another core answers 421 `wrong_core` with that core's URL, as /accept
 * does (see wrongCore.ts).
 *
 * A state carrying a verified launch (see launchState.ts): the offer is
 * re-derived with it; signed in, an account the launch is not bound to is
 * refused (403 `access_denied`, `reason: 'launch-wrong-account'`), and the
 * bound one gets `launch: { display? }`. Signed out, nothing of the launch
 * is answered.
 *
 * A client registered with `accountBinding`: signed in, an account other
 * than the bound one is refused (403 `access_denied`, `reason:
 * 'client-bound-elsewhere'`), and any account while the operator has bound
 * none (`reason: 'client-not-bound'`), before the screen is shown.
 */

import crypto from 'node:crypto';

import type { Request, Response } from 'express';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient } from '../storage.ts';
import type { SignedStatePayload } from '../signedState.ts';
import type { ResolvedScope } from '../scopeGrammar.ts';
import { verifyState, stateKeyFromConfig } from '../signedState.ts';
import { hasSigningKeys } from '../signingKeys.ts';
import { getClient, isRegistryClient, clientUnavailable, servedLogoUri } from '../clientRegistry.ts';
import { getClientBinding } from '../storage.ts';
import { resolveRequestedScope, entryCeiling, grantTooLarge, launchKey } from '../scopeGrammar.ts';
import { extensionGeneration } from '../extension.ts';
import type { VerifiedLaunch, ResolveAccountName } from '../launchState.ts';
import { openLaunch, launchAad, launchContextOf, subjectBindingMatches, launchIdOf } from '../launchState.ts';
import { audit } from '../audit.ts';
import { logServerError } from '../serverLog.ts';
import type { CurrentGrant } from '../consentComposition.ts';
import { composeShownOffer, subjectModeOf, streamIdsOf } from '../consentComposition.ts';
import type { WrongCoreSession } from '../wrongCore.ts';
import { isWrongCoreSession, wrongCoreBody, auditWrongCore } from '../wrongCore.ts';
import { metadataHostOf } from '../clientMetadata.ts';
import { resolveClientValidation } from '../clientValidation.ts';
import type { PlatformRoutedLabel } from '../audienceAccount.ts';
import { consentAudienceRefusal, consentAudienceAnswer, auditAudienceRefusal, addressAliasOfAudience, audienceNamesUsername, issuerAccountRefusal } from '../audienceAccount.ts';
import type { PerUserIssuerOf } from '../perUserIssuer.ts';
import { requestIssuer, stateIssuerRefusal } from '../perUserIssuer.ts';

/** A signed-in user, as the host app's resolver answers it. */
export type OfferSession = {
  userId: string;
  username: string;
  /** The token is a personal one (only those may see the user's grants). */
  personal?: boolean;
  /** The account's address aliases (a per-user resource may name one). */
  addressAliases?: string[];
  /** The account's address aliases another access holds (never bound; named in the refusal). */
  heldAddressAliases?: string[];
  /** Host-app data piggybacked (e.g. the MethodContext). */
  _context?: unknown;
};

export type OfferDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  /** Optional sign-in for the composed answer (same resolver as /accept). */
  resolveUser?: (params: { username: string; userToken: string; clientId?: string }) =>
  Promise<OfferSession | { refused: true; description: string } | WrongCoreSession | null>;
  /** The user's current grant for the client, or null. */
  readRegistryGrant?: (params: { session: OfferSession; clientId: string; streamIds?: string[] }) => Promise<CurrentGrant | null>;
  /** The host labels the platform answers itself (never an account's address). */
  isPlatformRoutedLabel?: PlatformRoutedLabel;
  /** The per-user issuer of a request on an account's host (`oauth:perUserIssuer`). */
  perUserIssuerOf?: PerUserIssuerOf;
  /** A launch bound by account name: the account the name designates (absent: such a launch fails closed). */
  resolveAccountName?: ResolveAccountName;
};

export type StateOffer =
  /** `launch`: the verified launch the state carries, opened (absent: none). */
  | { ok: true; client: OAuthClient; resolved: ResolvedScope; launch?: VerifiedLaunch }
  | { ok: false; status: number; error: string; description: string };

/** Bound on the memoised re-derivations (one per live state). */
export const OFFER_CACHE_SIZE = 1000;

type CacheEntry = { resolved: ResolvedScope; expiresAt: number };
const offerCache = new Map<string, CacheEntry>();

function cacheKey (payload: SignedStatePayload, client: OAuthClient, oidcEnabled: boolean, launch: VerifiedLaunch | null): string {
  // The installed grammar, the digest, the scope, the client version and the
  // launch together name one re-derivation; a client edit (new `updatedAt`)
  // or another grammar never hits an old entry.
  const parts: unknown[] = [extensionGeneration(), oidcEnabled, payload.clientId, String(client.updatedAt), payload.scope, payload.offerRef?.digest];
  if (launch != null) parts.push(launchKey(launchContextOf(launch)));
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

function cacheGet (key: string): ResolvedScope | null {
  const entry = offerCache.get(key);
  if (entry == null) return null;
  if (entry.expiresAt <= Date.now()) {
    offerCache.delete(key);
    return null;
  }
  // Least recently used goes first: re-insert on hit.
  offerCache.delete(key);
  offerCache.set(key, entry);
  return entry.resolved;
}

function cacheSet (key: string, resolved: ResolvedScope, expiresAt: number): void {
  offerCache.delete(key);
  offerCache.set(key, { resolved, expiresAt });
  while (offerCache.size > OFFER_CACHE_SIZE) {
    const oldest = offerCache.keys().next().value;
    if (oldest === undefined) break;
    offerCache.delete(oldest);
  }
}

/**
 * Re-derive the synthesised offer a state points at. Refuses an unknown
 * client, one not usable here (suspended, under review, another region) and
 * a digest mismatch (the client or the grammar changed
 * since /authorize: the user must restart).
 */
export async function resolveStateOffer (
  deps: OfferDeps, payload: SignedStatePayload
): Promise<StateOffer> {
  if (payload.offerRef?.kind !== 'synthesised') {
    return { ok: false, status: 400, error: 'invalid_request', description: 'signed state carries no offer reference' };
  }
  const client = await getClient(deps.platform, payload.clientId);
  if (client == null || !isRegistryClient(client)) {
    return { ok: false, status: 400, error: 'invalid_request', description: 'unknown client' };
  }
  const unavailable = clientUnavailable(client, deps.config);
  if (unavailable != null) {
    return { ok: false, status: 403, error: 'access_denied', description: unavailable.description };
  }
  // The verified launch, sealed in the state: opened with this authorization
  // (client id and PKCE challenge); a block that does not open is a state
  // that was not issued as such.
  let launch: VerifiedLaunch | null = null;
  if (payload.launch != null) {
    launch = openLaunch(stateKeyFromConfig(deps.config), launchAad(payload.clientId, payload.codeChallenge), payload.launch.enc);
    if (launch == null) return { ok: false, status: 400, error: 'invalid_request', description: 'signed state malformed' };
  }
  const withLaunch = launch != null ? { launch } : {};
  const oidcEnabled = hasSigningKeys(deps.config);
  const key = cacheKey(payload, client, oidcEnabled, launch);
  const cached = cacheGet(key);
  if (cached != null) return { ok: true, client, resolved: cached, ...withLaunch };
  const resolved = resolveRequestedScope(client, payload.scope.join(' '),
    { oidcEnabled, ...(launch != null ? { launch: launchContextOf(launch) } : {}) });
  if (!resolved.ok) {
    return { ok: false, status: 400, error: 'invalid_scope', description: resolved.description };
  }
  if (resolved.digest !== payload.offerRef.digest) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      description: 'the consent request changed since it was issued, restart the authorization flow',
    };
  }
  // `exp` is in seconds (the state's own lifetime).
  cacheSet(key, resolved, payload.exp * 1000);
  return { ok: true, client, resolved, ...withLaunch };
}

/** The refusal of an account a launch is not bound to (`/offer`, `/accept`). */
export const LAUNCH_WRONG_ACCOUNT = {
  error: 'access_denied',
  error_description: 'this authorization was started for another account',
  reason: 'launch-wrong-account',
};

/**
 * The refusal of a signed-in account a launch is not bound to (`/offer`,
 * `/accept`), audited; null when the launch binds no account or this one. A
 * binding that cannot be checked (resolver missing or failing) is a server
 * error, never a pass.
 */
export async function launchBindingRefusal (
  launch: VerifiedLaunch, userId: string, resolveAccountName: ResolveAccountName | undefined,
  auditFields: { clientId: string; requestedScope: string[] }
): Promise<{ status: number; body: Record<string, string> } | null> {
  let bound: boolean;
  try {
    bound = await subjectBindingMatches(launch.subjectBinding, userId, resolveAccountName);
  } catch (err: unknown) {
    logServerError('launch: the subject binding could not be checked', err);
    return { status: 500, body: { error: 'server_error', error_description: 'failed to check the launch binding' } };
  }
  if (bound) return null;
  // The attempting account is named (`attemptedBy`, the row stays on the
  // platform trail): the one useful field of an incident ("who tried a
  // launch bound to someone else").
  await audit('oauth.consent.refused', { ...auditFields, attemptedBy: userId, reason: LAUNCH_WRONG_ACCOUNT.reason, launchId: launchIdOf(launch.burnId) });
  return { status: 403, body: LAUNCH_WRONG_ACCOUNT };
}

/** The refusal of an account other than the one a bound client serves (`/offer`, `/accept`). */
export const CLIENT_BOUND_ELSEWHERE = {
  error: 'access_denied',
  error_description: 'this application serves another account',
  reason: 'client-bound-elsewhere',
};

/**
 * The refusal of a consent on a client registered with `accountBinding` that
 * no account is bound to yet: the operator names the account
 * (`bin/oauth-client.js bind`), a consent never does.
 */
export const CLIENT_NOT_BOUND = {
  error: 'access_denied',
  error_description: 'this application is not bound to an account yet',
  reason: 'client-not-bound',
};

/**
 * The refusal of a signed-in account a client registered with
 * `accountBinding` does not serve (`client-bound-elsewhere`), or of any
 * account while the operator has bound none (`client-not-bound`), audited
 * (the attempting account named, on the platform trail); null when the client
 * is not bound to one account, or serves this one. An unreadable binding
 * throws (a server error, never a pass).
 */
export async function clientBindingRefusal (
  platform: PlatformDB, client: OAuthClient | null | undefined, userId: string,
  auditFields: { clientId: string; requestedScope: string[] }
): Promise<{ status: number; body: Record<string, string> } | null> {
  if (client == null || !isRegistryClient(client) || client.accountBinding !== true) return null;
  const binding = await getClientBinding(platform, client.clientId);
  if (binding != null && binding.userId === userId) return null;
  const body = binding == null ? CLIENT_NOT_BOUND : CLIENT_BOUND_ELSEWHERE;
  await audit('oauth.consent.refused', { ...auditFields, attemptedBy: userId, reason: body.reason });
  return { status: 403, body };
}

/**
 * The signed-in user behind an optional `username` + `userToken` pair: the
 * session of a valid PERSONAL token, else null (any failure, a refused or a
 * non-personal token alike: no oracle beyond what /accept already gives).
 * An account served by another core is told apart, as /accept tells it.
 */
async function personalSession (deps: OfferDeps, body: Record<string, unknown>, clientId: string): Promise<OfferSession | WrongCoreSession | null> {
  if (deps.resolveUser == null) return null;
  if (typeof body.username !== 'string' || body.username.length === 0 ||
      typeof body.userToken !== 'string' || body.userToken.length === 0) return null;
  let s: OfferSession | { refused: true } | WrongCoreSession | null;
  try {
    s = await deps.resolveUser({ username: body.username, userToken: body.userToken, clientId });
  } catch {
    return null;
  }
  if (isWrongCoreSession(s)) return s;
  if (s == null || (s as { refused?: unknown }).refused === true) return null;
  const session = s as OfferSession;
  return session.personal === true ? session : null;
}

export function handleOffer (deps: OfferDeps) {
  return async function offer (req: Request, res: Response): Promise<void> {
    const stateKey = stateKeyFromConfig(deps.config);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.state !== 'string' || body.state.length === 0) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'state is required' });
    }
    const verified = verifyState(stateKey, body.state);
    if (!verified.ok) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: `signed state ${verified.reason}` });
    }
    // The consent goes on at the issuer the authorization was made at.
    const current = await requestIssuer(deps.config, deps.perUserIssuerOf, req);
    const otherIssuer = stateIssuerRefusal(deps.config, verified.payload.issuer, current);
    if (otherIssuer != null) return sendJson(res, otherIssuer.status, otherIssuer.body);
    const r = await resolveStateOffer(deps, verified.payload);
    if (!r.ok) return sendJson(res, r.status, { error: r.error, error_description: r.description });
    const c = r.client;
    // Who vouches for the client (its badge), decided here, never by the UI.
    const validation = await resolveClientValidation(deps.platform, deps.config, c);
    const answer: Record<string, unknown> = {
      // Operator-registered display fields only (a metadata-document
      // client's come from its document, the links only on its host).
      // `name` / `description`: a text or a map by language code
      // (`clientName`, the plain fallback); the logo only when https and on
      // the `oauth:logoHosts` allow-list.
      client: {
        clientId: c.clientId,
        clientName: c.clientName,
        name: c.name,
        description: c.description,
        logoUri: servedLogoUri(c, deps.config),
        clientUri: c.clientUri,
        policyUri: c.policyUri,
        tosUri: c.tosUri,
        // A metadata-document client: the host its document came from, which
        // every consent screen shows next to the name (never the name alone).
        ...(c.origin === 'metadata-document' && typeof c.metadataUrl === 'string'
          ? { origin: c.origin, metadataUrl: c.metadataUrl, ...metadataHostOf(c.metadataUrl) }
          : {}),
        ...(c.origin === 'developer' ? { origin: c.origin } : {}),
        validation,
      },
      offer: { allowUserChoice: false, ...r.resolved.offer },
      scope: r.resolved.requested,
    };
    const signInAttempted = body.username !== undefined || body.userToken !== undefined;
    if (!signInAttempted) return sendJson(res, 200, answer);

    // Signed in: the composition of the user's current grant and the request
    // (what /accept will check a `shownDigest` against). Never memoised.
    const session = await personalSession(deps, body, c.clientId);
    if (session == null) return sendJson(res, 200, { ...answer, authenticated: false });
    if (isWrongCoreSession(session)) {
      await auditWrongCore(verified.payload);
      return sendJson(res, 421, wrongCoreBody(session));
    }
    // A per-user resource must be the signed-in account's own address: said
    // here, before the consent screen is shown, as /accept will refuse it.
    const audienceRefused = consentAudienceRefusal(verified.payload.audience, c, session, deps.isPlatformRoutedLabel);
    if (audienceRefused != null) {
      await auditAudienceRefusal(verified.payload, audienceRefused);
      const refusal = consentAudienceAnswer(audienceRefused);
      return sendJson(res, refusal.status, refusal.body);
    }
    // An address alias the audience names: the grant adopts it (shown here).
    const adopt = addressAliasOfAudience(verified.payload.audience, c, session, deps.isPlatformRoutedLabel);
    // At a per-user issuer, only the account its host names consents (audited
    // under its own reason, answered as an audience mismatch).
    if (issuerAccountRefusal(current.perUser?.label, session, adopt, deps.isPlatformRoutedLabel) != null) {
      await auditAudienceRefusal(verified.payload, 'issuer-account');
      const refusal = consentAudienceAnswer('mismatch');
      return sendJson(res, refusal.status, refusal.body);
    }
    // A launch bound to one account: told here, to the signed-in account
    // about itself only, before the screen (and the launch's texts) is shown.
    if (r.launch != null) {
      // A launch past its own expiry: answered as /accept will answer it.
      if (Date.now() / 1000 >= r.launch.exp) {
        return sendJson(res, 400, {
          error: 'invalid_request', error_description: 'the launch has expired, restart the authorization flow', reason: 'launch-expired',
        });
      }
      const refused = await launchBindingRefusal(r.launch, session.userId, deps.resolveAccountName,
        { clientId: c.clientId, requestedScope: verified.payload.scope });
      if (refused != null) return sendJson(res, refused.status, refused.body);
    }
    // A client bound to another account, or to none yet: told before the
    // screen is shown.
    const boundElsewhere = await clientBindingRefusal(deps.platform, c, session.userId,
      { clientId: c.clientId, requestedScope: verified.payload.scope });
    if (boundElsewhere != null) return sendJson(res, boundElsewhere.status, boundElsewhere.body);
    const currentGrant = deps.readRegistryGrant != null
      ? await deps.readRegistryGrant({ session, clientId: c.clientId, streamIds: streamIdsOf(r.resolved.offer.permissions) })
      : null;
    const atUsername = audienceNamesUsername(verified.payload.audience, c, session, deps.isPlatformRoutedLabel);
    const composition = composeShownOffer(r.resolved, currentGrant, c, adopt, atUsername);
    if (!composition.ok) {
      return sendJson(res, 400, {
        error: 'invalid_scope',
        error_description: 'conflicting permission level on a requested resource: ' + composition.error.message,
        reason: 'permission-level-conflict',
      });
    }
    // The grant the consent would leave (the request joined with the current
    // grant) is bounded like a request: a client cannot grow a grant past its
    // ceiling by asking a little at a time.
    const ceiling = entryCeiling(c);
    if (composition.shown.permissions.length > ceiling) return sendJson(res, 400, grantTooLarge(ceiling));
    return sendJson(res, 200, {
      ...answer,
      authenticated: true,
      offer: composition.shown,
      shownDigest: composition.shownDigest,
      currentGrant: currentGrant == null ? null : { subjectMode: subjectModeOf(currentGrant.aliased) },
      subjectChange: composition.subjectChange,
      ...(adopt != null ? { addressAlias: adopt } : {}),
      // The launch's texts, for the bound account only (never signed out).
      ...(r.launch != null ? { launch: { ...(r.launch.display != null ? { display: r.launch.display } : {}) } } : {}),
    });
  };
}

/** Test-only: empty the memoised re-derivations. */
export function _resetForTests (): void {
  offerCache.clear();
}

function sendJson (res: Response, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
