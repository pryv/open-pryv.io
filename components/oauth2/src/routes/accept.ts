/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: `POST /oauth2/authorize/accept` handler.
 *
 * Called from the consent UI after the user accepts. Body:
 *   { state: <signed-state>, username: <user>, userToken: <user's
 *     personal access token>,
 *     grantedPermissions: Permission[] }   (the kept subset of the
 *     signed offer's granular permission set (full accesses.create
 *     lexicon: stream AND feature permissions)).
 *
 * Server flow:
 *   1. Verify the signed state (400 on tamper/expired).
 *   2. Validate grantedPermissions ⊆ the signed offer's permissions
 *      (consent downgrade; exact-entry identity).
 *   3. Resolve {username, userToken} → an authenticated user-session
 *      handle via the injected `resolveUser` helper. The handle carries
 *      whatever the host app needs to make subsequent API calls on
 *      behalf of the user (a MethodContext in the real wiring).
 *   4. Use the injected `createAccess` helper to mint an app access
 *      under that user. The user is the auth principal: the full
 *      accesses.create chain runs (permission checks + hooks).
 *   5. Persist the code row in PlatformDB, keyed by the code's SHA-256:
 *      {accessId, coreId, userId, …}, never the access token nor the
 *      username (PlatformDB is replicated to every core). At /token time,
 *      after PKCE verification, this same core reads the access back from
 *      its own storage; the user is gone by then, so all access creation
 *      MUST happen here.
 *   6. Return the redirect URL `redirect_uri?code=…&state=…&iss=…`.
 *
 * Registry clients: the consent screen composes the user's current grant
 * with the request (see consentComposition.ts). The body may carry
 * `shownDigest` (the digest of that composed screen, from the signed-in
 * /oauth2/authorize/offer) and `acknowledgeSubjectChange`. With
 * `shownDigest`, the grant becomes exactly what was ticked (plus its kept
 * restrictions and the client's default forbids); without it, the consent
 * is joined into the grant. A stale `shownDigest`, or a change of subject
 * mode without both `shownDigest` and the acknowledgement, answers 400
 * `invalid_request` with a machine-readable `reason`
 * (`consent-out-of-date`, `subject-change-unacknowledged`). Other refusals
 * the consent UI tells apart carry one too, among them `permission-level-conflict`,
 * `keep-one-stream`, `consent-widens-offer`, `grant-too-large` (the
 * grant the consent would leave is above the client's entry ceiling, with
 * or without `shownDigest`) and `request-no-reach`. Both fields are ignored
 * for app-account clients.
 *
 * With `shownDigest`, the session minted is cut to the request: the granted
 * entries the request names, at the lower of the two levels (the grant
 * keeps everything ticked). A consent that keeps none of the request's
 * streams is refused with `request-no-reach` before anything is written.
 *
 * An account the platform places on another core answers 421 `wrong_core`
 * with that core's URL instead of the uniform 401 (see wrongCore.ts).
 *
 * A state carrying a verified launch (see launchState.ts): a launch past its
 * expiry is refused (`launch-expired`), an account it is not bound to too
 * (403, `launch-wrong-account`), both before anything is written; once every
 * other check passed, the launch is burnt (one consent per launch; already
 * burnt: `launch-used`) and the session records its context.
 *
 * A client registered with `accountBinding`: an account other than the one
 * it is bound to is refused (403, `client-bound-elsewhere`) before anything
 * is written; the first consent binds it, last before the consent is
 * written, and the binding is removed again when that consent then fails and
 * the account holds no live grant of the client (a concurrent consent of the
 * same account that succeeded keeps it).
 *
 * Refuse path: when the user declines, the consent UI does NOT call
 * this endpoint: it calls `POST /oauth2/authorize/refuse` (see
 * refuse.ts), which verifies the signed state and returns the
 * `redirect_uri?error=access_denied&state=…&iss=…` URL to navigate to.
 */

import { createRequire } from 'node:module';

import type { Request, Response } from 'express';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ResolvedScope } from '../scopeGrammar.ts';
import type { OAuthClient } from '../storage.ts';
import type { CurrentGrant, Composition, SubjectChange } from '../consentComposition.ts';
import type { WrongCoreSession } from '../wrongCore.ts';
import type { PolicyRefusal } from '../clientValidation.ts';
import { isWrongCoreSession, wrongCoreBody, auditWrongCore } from '../wrongCore.ts';
import type { PlatformRoutedLabel } from '../audienceAccount.ts';
import { consentAudienceRefusal, consentAudienceAnswer, auditAudienceRefusal, addressAliasOfAudience, audienceNamesUsername, issuerAccountRefusal, AUDIENCE_ACCOUNT_MISMATCH } from '../audienceAccount.ts';
import type { PerUserIssuerOf } from '../perUserIssuer.ts';
import { requestIssuer, stateIssuerRefusal } from '../perUserIssuer.ts';
import type { LaunchContext, VerifiedLaunch, ResolveAccountName } from '../launchState.ts';
import { launchContextOf, launchIdOf, MAX_LAUNCH_LIFETIME_SECONDS } from '../launchState.ts';
const require = createRequire(import.meta.url);

const { resolveStateOffer, launchBindingRefusal, clientBindingRefusal, CLIENT_BOUND_ELSEWHERE } = require('./offer.ts');
const { composeShownOffer, nextGrantPermissions, grantEntryCount, REQUEST_NO_REACH, streamIdsOf } = require('../consentComposition.ts');
const { getClient, clientUnavailable } = require('../clientRegistry.ts');
const { clientLifetimes } = require('../clientLifetimes.ts');

const { generateToken } = require('../secureToken.ts');
const { verifyState, stateKeyFromConfig } = require('../signedState.ts');
const { setCode, markLaunchUsed, bindClientIfAbsent, deleteClientBinding, CODE_TTL_SECONDS: STORED_CODE_TTL_SECONDS } = require('../storage.ts');
const { recordFirstConsent, METADATA_STALE } = require('../clientMetadata.ts');
const { grantedScopeTokens, entryCeiling, grantTooLarge } = require('../scopeGrammar.ts');
const { computeGrantState, toClientView } = require('../extension.ts');
const { indexSession } = require('../sessionIndex.ts');
const { clientPolicy, testersRefusal, scopeTemplateRefusal, reserveLevelGrant, releaseLevelGrant } = require('../clientValidation.ts');
const { audit } = require('../audit.ts');
const { logServerError, logServerWarning } = require('../serverLog.ts');
// Permission-lexicon single point: the consent-grant rule (subset +
// all-or-nothing default + mandatory locks) is shared with the cmc
// accept path.
const { checkConsentGrant, normalizePermissions } =
  require('business/src/accesses/permissionSet.ts');
const { canonicalStreamId } = require('mall/src/helpers/storeDataUtils.ts');

/** Authenticated user-session handle, opaque to this module. */
export type UserSession = {
  userId: string;
  username: string;
  /** When the user signed in for the token presented (seconds), if known. */
  authTime?: number;
  /** The account's address aliases (a per-user resource may name one). */
  addressAliases?: string[];
  /** The account's address aliases another access holds (never bound; named in the refusal). */
  heldAddressAliases?: string[];
  /** Host-app data piggybacked through createAccess (e.g. MethodContext). */
  [key: string]: unknown;
};

/** The token is valid but may not grant OAuth access; `description` says why. */
export type RefusedSession = { refused: true; description: string };

/**
 * Resolver provided by the route mount: {username, userToken} → session,
 * refusal, an account served by another core (see wrongCore.ts), or null.
 */
export type ResolveUser = (params: { username: string; userToken: string; clientId?: string })
=> Promise<UserSession | RefusedSession | WrongCoreSession | null>;

function isRefusedSession (session: UserSession | RefusedSession): session is RefusedSession {
  return session.refused === true;
}

function isRefusal (v: UserSession | Refusal): v is Refusal {
  return typeof (v as Refusal).status === 'number' && (v as Refusal).body != null;
}

/** Access-creator provided by the route mount: mints an OAuth app access for the resolved user. */
export type CreateAccess = (params: {
  session: UserSession;
  clientId: string;
  scope: string[];
  expiresAt: number;
  /**
   * Granular (cmc-offer) grants only: the signed offer material + the
   * user's granted subset (already validated ⊆ offer). The mount
   * ensures the durable CMC data-grant exists (drives
   * `consent/accept-cmc`, or reuses/widens an existing grant on
   * re-authorization) and mints the short-TTL access from the
   * data-grant's current permissions.
   */
  offer?: {
    offerName: string;
    capabilityUrl: string;
    capabilityId: string | null;
    offerEventId: string | null;
    permissions: Array<Record<string, unknown>>;
  } | {
    /** Registry client: offer synthesised by the extension's grammar, no CMC. */
    kind: 'synthesised';
    permissions: Array<Record<string, unknown>>;
    /**
     * The app asked for a pseudonym, or the client is `pairwise`: the grant
     * (and every session of it) carries an alias, the subject the app sees.
     */
    randomAlias?: boolean;
    /**
     * The address alias the authorization's per-user resource names: the
     * grant carries it (instead of a minted alias). The mount refuses it
     * with code `audience-account-mismatch` when the account cannot give it.
     */
    adoptAlias?: string;
    /**
     * The per-user resource names the account's username: a current grant
     * that adopted an address alias is replaced (the acknowledged change of
     * subject), never joined.
     */
    atUsername?: boolean;
    /**
     * A consent made on the composed screen (`shownDigest`): the request's
     * permissions. The session's chain is cut to the granted entries they
     * name (see consentComposition.ts `sessionChainOf`), the grant is not;
     * when that leaves nothing, the mount refuses the consent with code
     * `request-no-reach` before writing anything.
     */
    requestedPermissions?: Array<Record<string, unknown>>;
  };
  grantedPermissions?: Array<Record<string, unknown>>;
  /** Registry client: the grant's permissions after this consent (final set). */
  grantPermissions?: Array<Record<string, unknown>>;
  /** Registry client: the acknowledged change of subject mode, if any. */
  subjectChange?: SubjectChange | null;
  /**
   * Registry client: the grant's state after this consent, stored on the
   * grant under the extension's name (replacing the previous one; `value`
   * undefined removes it).
   */
  grantState?: { name: string | null; value: unknown };
  /**
   * A registry client's authorization naming a resource server (`aud` /
   * `resource`): the session records it (server-owned), so the data API can
   * refuse the token when `oauth:audienceBoundSessions` is on.
   */
  audience?: string;
  /**
   * A registry client's authorization carrying a verified launch: the
   * session records it (`clientData.oauth.launch`, server-owned).
   */
  launch?: LaunchContext;
}) => Promise<{
  accessId: string;
  accessToken: string;
  apiEndpoint: string;
  dataGrantAccessId?: string;
  /** The chain's consent (what the code and refresh rows carry). */
  permissions?: Array<Record<string, unknown>>;
  /** What the minted session row stores, without its selfRevoke override (the scope echo input). */
  sessionPermissions?: Array<Record<string, unknown>>;
  /** The grant carries an alias (a pseudonymous grant): told to the scope echo. */
  aliased?: boolean;
}>;

/**
 * Registry clients: the user's current grant for the client (read only), or
 * null when there is none.
 */
export type ReadRegistryGrant = (params: { session: UserSession; clientId: string; streamIds?: string[] }) => Promise<CurrentGrant | null>;

/** Shape of the inputs the host app injects. */
export type AcceptDeps = {
  config: { get (key: string): unknown };
  platform: PlatformDB;
  resolveUser: ResolveUser;
  createAccess: CreateAccess;
  /** Absent: a registry client's consent is composed as if no grant existed. */
  readRegistryGrant?: ReadRegistryGrant;
  /** The host labels the platform answers itself (never an account's address). */
  isPlatformRoutedLabel?: PlatformRoutedLabel;
  /** The per-user issuer of a request on an account's host (`oauth:perUserIssuer`). */
  perUserIssuerOf?: PerUserIssuerOf;
  /** A launch bound by account name: the account the name designates (absent: such a launch fails closed). */
  resolveAccountName?: ResolveAccountName;
};

type Refusal = { status: number; body: { error: string; error_description: string; reason?: string; coreUrl?: string } };

/** The consent-grant rule's refusal (granted against the offer the screen showed), or null. */
function consentRefusal (
  granted: Array<Record<string, unknown>>,
  offered: { permissions: Array<Record<string, unknown>>; allowUserChoice: boolean }
): Refusal | null {
  let offeredConsent;
  try {
    offeredConsent = normalizePermissions(offered.permissions, { consent: true });
  } catch (e: unknown) {
    // The offer in the signed state was validated at /authorize
    // (resolveOffer rejects e.g. exclusion masks), so reaching here means
    // a stale/forged state. Fail closed with a clean 400, never a 500.
    return {
      status: 400,
      body: { error: 'invalid_scope', error_description: 'consent offer is invalid: ' + ((e as Error)?.message ?? String(e)) },
    };
  }
  // THE consent-grant rule (single point, shared with the cmc accept
  // path): granted ⊆ offered; without the offer's allowUserChoice the
  // grant is ALL OR NOTHING; with it, entries annotated mandatory
  // must still be granted.
  const check = checkConsentGrant(granted, offeredConsent, offered.allowUserChoice);
  if (check.ok) return null;
  const offending = summariseOffending(check.offending);
  const description =
    check.reason === 'choice-not-allowed'
      ? 'this consent is all-or-nothing (the offer does not allow user choice); missing: ' + offending
      : check.reason === 'mandatory-refused'
        ? 'mandatory permissions cannot be unticked; missing: ' + offending
        : 'grantedPermissions must be a subset of the offered permissions; offending: ' + offending;
  return { status: 400, body: { error: 'invalid_scope', error_description: description } };
}

/**
 * A consent asking for a stream at a level that cannot be joined with the
 * level already granted on it (`read` and `create-only`): the only level
 * covering both would grant a capability nobody consented to. A consent
 * error, not a server fault: the description names the stream and both
 * levels, for the consent screen; refused consents are audited.
 */
async function levelConflictRefusal (err: unknown, payload: { clientId: string; scope: string[] }): Promise<Refusal> {
  const description = 'conflicting permission level on a requested resource: ' +
    String((err as Error)?.message ?? '');
  logServerWarning('accept: consent refused, ' + description);
  await audit('oauth.consent.refused', {
    clientId: payload.clientId,
    requestedScope: payload.scope,
    reason: 'permission-level-conflict',
  });
  return { status: 400, body: { error: 'invalid_scope', error_description: description, reason: 'permission-level-conflict' } };
}

/** The consent UI's last screen is not this composition any more. */
export const STALE_SCREEN = 'the consent screen is out of date, restart the authorization flow';
/** A change of subject mode reached /accept without the user's acknowledgement. */
export const SUBJECT_CHANGE_UNACKNOWLEDGED = 'the change of identity mode must be acknowledged';

/** Authorization-code lifetime (10 minutes, the maximum RFC 6749 §4.1.2 recommends), owned by storage. */
export const CODE_TTL_SECONDS = STORED_CODE_TTL_SECONDS;

/** Express-style handler factory. */
export function handleAccept (deps: AcceptDeps) {
  return async function accept (req: Request, res: Response): Promise<void> {
    const current = await requestIssuer(deps.config, deps.perUserIssuerOf, req);
    const issuer = current.issuer;
    const stateKey = stateKeyFromConfig(deps.config);
    if (!issuer || !stateKey) {
      return sendJson(res, 500, { error: 'server_error', error_description: 'service:api or oauth:stateKey not configured' });
    }

    const body = req.body ?? {};
    if (!isNonEmptyString(body.state)) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'state is required' });
    }
    if (!isNonEmptyString(body.username)) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'username is required' });
    }
    if (!isNonEmptyString(body.userToken)) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'userToken is required' });
    }
    const verified = verifyState(stateKey, body.state);
    if (!verified.ok) {
      return sendJson(res, 400, {
        error: 'invalid_request',
        error_description: `signed state ${verified.reason}`,
      });
    }
    const payload = verified.payload;
    // The consent goes on at the issuer the authorization was made at.
    const otherIssuer = stateIssuerRefusal(deps.config, payload.issuer, current);
    if (otherIssuer != null) return sendJson(res, otherIssuer.status, otherIssuer.body);
    // A client suspended, put under review or not served in this core's
    // region consents to nothing, whatever its kind (no grant, no consent
    // record, no session).
    const stateClient = await getClient(deps.platform, payload.clientId);
    const unavailable = stateClient != null ? clientUnavailable(stateClient, deps.config) : null;
    if (unavailable != null) {
      return sendJson(res, 403, { error: 'access_denied', error_description: unavailable.description });
    }

    // Consent contract (selected by the signed state, never the
    // caller): the granular cmc-offer grant carries
    // `grantedPermissions`: the kept subset of the offer's signed
    // permission set (full lexicon: stream AND feature permissions).
    // A registry client's state carries the offer by reference: re-derive
    // it (digest-checked) instead of reading it from the state.
    let synthesised: ResolvedScope | null = null;
    let registryClient: OAuthClient | null = null;
    // The verified launch the state carries (registry clients), opened.
    let launch: VerifiedLaunch | null = null;
    if (payload.offer == null && payload.offerRef != null) {
      const r = await resolveStateOffer({ config: deps.config, platform: deps.platform }, payload);
      if (!r.ok) return sendJson(res, r.status, { error: r.error, error_description: r.description });
      synthesised = r.resolved;
      registryClient = r.client;
      launch = r.launch ?? null;
      // A launch past its own expiry consents to nothing (the state may live
      // longer than the launch).
      if (launch != null && Date.now() / 1000 >= launch.exp) {
        await audit('oauth.consent.refused', {
          clientId: payload.clientId, requestedScope: payload.scope, reason: 'launch-expired', launchId: launchIdOf(launch.burnId),
        });
        return sendJson(res, 400, {
          error: 'invalid_request', error_description: 'the launch has expired, restart the authorization flow', reason: 'launch-expired',
        });
      }
    } else if (payload.offer == null) {
      // Every authorize-issued state carries the resolved offer; a
      // state without one is stale or foreign.
      return sendJson(res, 400, {
        error: 'invalid_request',
        error_description: 'signed state carries no consent offer — restart the authorization flow',
      });
    }
    if (!Array.isArray(body.grantedPermissions)) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'grantedPermissions must be an array' });
    }
    // Registry clients: the digest of the composed consent screen the UI
    // showed (absent: a consent UI that does not compose), and the user's
    // acknowledgement of a change of subject mode.
    const shownDigest: string | null = body.shownDigest === undefined || body.shownDigest === null ? null : body.shownDigest;
    if (shownDigest != null && !isNonEmptyString(shownDigest)) {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'shownDigest must be a non-empty string' });
    }
    if (body.acknowledgeSubjectChange !== undefined && typeof body.acknowledgeSubjectChange !== 'boolean') {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'acknowledgeSubjectChange must be a boolean' });
    }
    let grantedPermissions: Array<Record<string, unknown>>;
    try {
      grantedPermissions = normalizePermissions(body.grantedPermissions);
    } catch (e: unknown) {
      return sendJson(res, 400, {
        error: 'invalid_scope',
        error_description: 'grantedPermissions invalid: ' + ((e as Error)?.message ?? String(e)),
      });
    }
    // A registry consent never creates a stream: display names (which would
    // make the grant's creation add missing streams under the owner's
    // context) are dropped, as they are from the grammar's offer.
    if (synthesised != null) {
      grantedPermissions = grantedPermissions.map((p) => {
        const { defaultName: _d, name: _n, ...rest } = p;
        return rest;
      });
    }
    // One level per stream: the consent check compares entry SETS, so a
    // repeated stream (in any spelling) would pass it and then be refused
    // when the session access is created.
    const duplicateStream = firstDuplicateStream(grantedPermissions);
    if (duplicateStream != null) {
      return sendJson(res, 400, {
        error: 'invalid_scope',
        error_description: `stream "${duplicateStream}" appears more than once in grantedPermissions`,
      });
    }
    if (grantedPermissions.length === 0) {
      return sendJson(res, 400, {
        error: 'invalid_scope',
        error_description: 'grantedPermissions must keep at least one permission (refuse instead)',
      });
    }
    // The cmc:<offer-name> token, echoed as the RFC scope value.
    const granted: string[] = payload.scope;

    const resolveSession = async (): Promise<UserSession | Refusal> => {
      const s = await deps.resolveUser({ username: body.username, userToken: body.userToken, clientId: payload.clientId });
      if (s == null) {
        return {
          status: 401,
          body: { error: 'invalid_request', error_description: 'username + userToken did not resolve to a valid user session' },
        };
      }
      if (isWrongCoreSession(s)) {
        await auditWrongCore(payload);
        return { status: 421, body: wrongCoreBody(s) };
      }
      if (isRefusedSession(s)) return { status: 403, body: { error: 'access_denied', error_description: String(s.description) } };
      // A per-user resource must be the signed-in account's own address,
      // checked before anything is composed or written (every client kind:
      // the code row carries the audience for both).
      const audienceRefused = consentAudienceRefusal(payload.audience, stateClient, s, deps.isPlatformRoutedLabel);
      if (audienceRefused != null) {
        await auditAudienceRefusal(payload, audienceRefused);
        return consentAudienceAnswer(audienceRefused);
      }
      // An address alias is adopted by a registry client's grant only: an
      // app-account client's grant carries no alias, so its token would not
      // be usable at that address.
      if (synthesised == null && addressAliasOfAudience(payload.audience, stateClient, s, deps.isPlatformRoutedLabel) != null) {
        await auditAudienceRefusal(payload, 'mismatch');
        return consentAudienceAnswer('mismatch');
      }
      // At a per-user issuer, only the account its host names consents (at an
      // address alias, a registry consent that adopts it).
      const adopted = synthesised != null ? addressAliasOfAudience(payload.audience, stateClient, s, deps.isPlatformRoutedLabel) : null;
      if (issuerAccountRefusal(current.perUser?.label, s, adopted, deps.isPlatformRoutedLabel) != null) {
        await auditAudienceRefusal(payload, 'issuer-account');
        return consentAudienceAnswer('mismatch');
      }
      return s;
    };

    let session: UserSession;
    // The address alias the grant adopts (registry clients), or null.
    let adopt: string | null = null;
    // The per-user audience names the username (a grant holding an address
    // alias is then replaced, see composeShownOffer).
    let atUsername = false;
    // What createAccess checks the granted subset against (tree-aware), and,
    // for a registry client, the grant's final permissions.
    let offeredForMint: Array<Record<string, unknown>>;
    let grantPermissions: Array<Record<string, unknown>> | undefined;
    let subjectChange: SubjectChange | null = null;
    let grantState: { name: string | null; value: unknown } | undefined;
    if (synthesised == null) {
      const refused = consentRefusal(grantedPermissions,
        { permissions: payload.offer!.permissions, allowUserChoice: payload.offer!.allowUserChoice === true });
      if (refused != null) return sendJson(res, refused.status, refused.body);
      const s = await resolveSession();
      if (isRefusal(s)) return sendJson(res, s.status, s.body);
      session = s;
      offeredForMint = payload.offer!.permissions;
    } else {
      // A registry client: the screen shows the user's current grant
      // composed with the request, so the user must be known first.
      const s = await resolveSession();
      if (isRefusal(s)) return sendJson(res, s.status, s.body);
      session = s;
      // A launch bound to another account: refused before anything is
      // written (the launch is not burnt).
      if (launch != null) {
        const refused = await launchBindingRefusal(launch, session.userId, deps.resolveAccountName,
          { clientId: payload.clientId, requestedScope: payload.scope });
        if (refused != null) return sendJson(res, refused.status, refused.body);
      }
      // A client bound to another account: refused before anything is written.
      const boundElsewhere = await clientBindingRefusal(deps.platform, registryClient, session.userId,
        { clientId: payload.clientId, requestedScope: payload.scope });
      if (boundElsewhere != null) return sendJson(res, boundElsewhere.status, boundElsewhere.body);
      const current: CurrentGrant | null = deps.readRegistryGrant != null
        ? await deps.readRegistryGrant({
          session,
          clientId: payload.clientId,
          streamIds: streamIdsOf(synthesised.offer.permissions),
        })
        : null;
      adopt = addressAliasOfAudience(payload.audience, stateClient, session, deps.isPlatformRoutedLabel);
      atUsername = audienceNamesUsername(payload.audience, stateClient, session, deps.isPlatformRoutedLabel);
      const composition: Composition = composeShownOffer(synthesised, current, registryClient!, adopt, atUsername);
      if (!composition.ok) {
        const refused = await levelConflictRefusal(composition.error, payload);
        return sendJson(res, refused.status, refused.body);
      }
      if (shownDigest != null && shownDigest !== composition.shownDigest) {
        return sendJson(res, 400, { error: 'invalid_request', error_description: STALE_SCREEN, reason: 'consent-out-of-date' });
      }
      // A consent UI that showed the composition is checked against it; one
      // that did not (no shownDigest) against the request, as it showed it.
      const offered = shownDigest != null
        ? { permissions: composition.shown.permissions, allowUserChoice: composition.shown.allowUserChoice }
        : { permissions: synthesised.offer.permissions, allowUserChoice: synthesised.offer.allowUserChoice === true };
      const refused = consentRefusal(grantedPermissions, offered);
      if (refused != null) return sendJson(res, refused.status, refused.body);
      // A grant reaching no stream grants nothing: refuse instead.
      if (!grantedPermissions.some((p) => typeof p.streamId === 'string')) {
        return sendJson(res, 400, {
          error: 'invalid_scope',
          error_description: 'grantedPermissions must keep at least one stream permission (refuse instead)',
          reason: 'keep-one-stream',
        });
      }
      // Fail closed: a change of subject mode needs a screen that showed it
      // (shownDigest) and the user's explicit acknowledgement.
      if (composition.subjectChange != null &&
          !(shownDigest != null && body.acknowledgeSubjectChange === true)) {
        return sendJson(res, 400, {
          error: 'invalid_request', error_description: SUBJECT_CHANGE_UNACKNOWLEDGED, reason: 'subject-change-unacknowledged',
        });
      }
      subjectChange = composition.subjectChange;
      try {
        grantPermissions = nextGrantPermissions({
          granted: grantedPermissions, current, client: registryClient!, replace: shownDigest != null,
        }) as unknown as Array<Record<string, unknown>>;
      } catch (err: unknown) {
        if ((err as { code?: string } | null)?.code !== 'permission-level-conflict') throw err;
        const r = await levelConflictRefusal(err, payload);
        return sendJson(res, r.status, r.body);
      }
      // The grant this consent leaves is bounded like the composed offer at
      // /offer: a consent UI that never asked for the composition (no
      // shownDigest) cannot grow a grant past the client's ceiling a little
      // at a time either. Refused before anything is written.
      const ceiling = entryCeiling(registryClient!);
      if (grantEntryCount(grantPermissions!, registryClient!) > ceiling) {
        return sendJson(res, 400, grantTooLarge(ceiling));
      }
      offeredForMint = normalizePermissions(offered.permissions);
      // The grant's state, once its permissions are final and before anything
      // is written: an extension failure leaves the grant as it was.
      try {
        grantState = await computeGrantState({
          permissions: grantPermissions!, requestedTokens: synthesised.grammarTokens, client: toClientView(registryClient!),
        });
      } catch (err: unknown) {
        logServerError('accept: the grant state of a registry consent could not be computed', err);
        return sendJson(res, 500, { error: 'server_error', error_description: 'failed to compute the grant state' });
      }
    }

    // The operator's policy for a client of this level, decided again now
    // that the account is known (the level may have changed since
    // /authorize): refused, testers only, the scope template, the cap on the
    // accounts reached. Nothing is written before.
    // The account's unit under `maxGrants` is reserved last, just before the
    // consent is written, and released if writing it fails.
    let reservedUnit = false;
    let validationLevel: string | undefined;
    if (stateClient != null) {
      const { validation, policy, refused: served } = await clientPolicy(deps.platform, deps.config, stateClient);
      validationLevel = validation.level;
      const refused = served ?? testersRefusal(stateClient, policy, session.userId, session.username);
      // The template is checked on the permissions resolved for this client
      // (the ones the consent shows and grants).
      const outsideTemplate = refused == null && synthesised != null
        ? scopeTemplateRefusal(validation.level, policy.scopeTemplate, synthesised.offer.permissions)
        : null;
      let capped: PolicyRefusal | null = null;
      if (refused == null && outsideTemplate == null && policy.maxGrants != null) {
        const r = await reserveLevelGrant(deps.platform, payload.clientId, session.userId, policy.maxGrants);
        capped = r.refused;
        reservedUnit = r.reserved;
      }
      const denied = refused ?? capped;
      if (denied != null || outsideTemplate != null) {
        const reason = denied?.reason ?? 'client-scope-template';
        await audit('oauth.consent.refused', { clientId: payload.clientId, requestedScope: payload.scope, reason, validationLevel });
        return sendJson(res, denied?.status ?? 400, {
          error: denied?.error ?? 'invalid_scope',
          error_description: denied?.description ?? outsideTemplate,
          reason,
        });
      }
    }
    const releaseUnit = async (): Promise<void> => {
      if (!reservedUnit) return;
      try {
        await releaseLevelGrant(deps.platform, payload.clientId, session.userId);
      } catch (err: unknown) {
        logServerError('accept: the account\'s maxGrants unit could not be released after a failed consent', err);
      }
    };

    // One consent per launch: burnt last, once every check passed and just
    // before the consent is written (atomic: of two concurrent consents of one
    // launch, one gets here). A failure from here on leaves it burnt: the app
    // starts a new launch.
    if (launch != null) {
      let fresh: boolean;
      try {
        // Kept for the longest life a launch may have, whatever `exp` the
        // hook answered: an `exp` taken relative to the verification must not
        // let a consumed launch be verified and consented again.
        fresh = await markLaunchUsed(deps.platform, launch.burnId,
          Math.max(launch.exp * 1000, Date.now() + MAX_LAUNCH_LIFETIME_SECONDS * 1000));
      } catch (err: unknown) {
        await releaseUnit();
        logServerError('accept: the launch could not be marked used', err);
        return sendJson(res, 500, { error: 'server_error', error_description: 'failed to record the launch' });
      }
      if (!fresh) {
        await releaseUnit();
        await audit('oauth.consent.refused', {
          clientId: payload.clientId, requestedScope: payload.scope, reason: 'launch-used', launchId: launchIdOf(launch.burnId),
        });
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'launch already used', reason: 'launch-used' });
      }
    }

    // A client bound to one account: the first consent binds it, last before
    // the consent is written (one atomic insert-if-absent: of two accounts
    // consenting at once, one is bound and the other refused). Undone if the
    // consent then fails; a binding found in place is never removed here.
    let boundHere: { userId: string; coreId: string; boundAt: number } | null = null;
    if (registryClient != null && registryClient.accountBinding === true) {
      let bound: { binding: { userId: string; coreId: string; boundAt: number }; created: boolean };
      try {
        bound = await bindClientIfAbsent(deps.platform, payload.clientId,
          { userId: session.userId, coreId: String(deps.config.get('core:id') ?? 'single'), boundAt: Date.now() });
      } catch (err: unknown) {
        await releaseUnit();
        logServerError('accept: the client binding could not be recorded', err);
        return sendJson(res, 500, { error: 'server_error', error_description: 'failed to record the client binding' });
      }
      if (bound.binding.userId !== session.userId) {
        await releaseUnit();
        await audit('oauth.consent.refused', {
          clientId: payload.clientId, requestedScope: payload.scope, attemptedBy: session.userId, reason: CLIENT_BOUND_ELSEWHERE.reason,
        });
        return sendJson(res, 403, CLIENT_BOUND_ELSEWHERE);
      }
      if (bound.created) boundHere = bound.binding;
    }
    // Undone only when the account holds no live grant of the client after
    // the failure: a concurrent consent of the same account (two tabs, a
    // double submit) that succeeded keeps the binding its grant relies on.
    // Without a way to read the grant, or when the read fails, the binding
    // stays (harmless: the account tried to consent; the operator can unbind).
    const undoBinding = async (): Promise<void> => {
      if (boundHere == null || deps.readRegistryGrant == null) return;
      try {
        if (await deps.readRegistryGrant({ session, clientId: payload.clientId }) != null) return;
        await deleteClientBinding(deps.platform, payload.clientId, boundHere);
      } catch (err: unknown) {
        logServerError('accept: the client binding of a failed consent could not be checked or removed', err);
      }
    };

    // Mint the app access under the resolved user. The durable consent
    // record (CMC data-grant, or the registry client's grant) is created or
    // updated first through the API on the user's behalf; the session is
    // then minted from it.
    // The client's own access-token lifetime, clamped to the platform's.
    const accessExpiresAt = Date.now() + clientLifetimes(deps.config, stateClient).accessTokenTTL * 1000;
    let access;
    try {
      access = await deps.createAccess({
        session,
        clientId: payload.clientId,
        scope: granted,
        expiresAt: accessExpiresAt,
        offer: synthesised != null
          ? {
              kind: 'synthesised',
              permissions: offeredForMint,
              randomAlias: adopt != null || synthesised.offer.randomAlias === true,
              ...(adopt != null ? { adoptAlias: adopt } : {}),
              ...(atUsername ? { atUsername: true } : {}),
              ...(shownDigest != null ? { requestedPermissions: normalizePermissions(synthesised.offer.permissions) } : {}),
            }
          : payload.offer!,
        grantedPermissions,
        ...(grantPermissions != null ? { grantPermissions, subjectChange, grantState } : {}),
        // Registry clients only: their sessions are the ones a resource server
        // can exchange; an app-account session keeps no audience (it would be
        // refused at the data API with no exchange to replace it).
        ...(synthesised != null && payload.audience != null ? { audience: payload.audience } : {}),
        // The session carries the launch (server-owned), as every session of
        // this authorization will.
        ...(launch != null ? { launch: launchContextOf(launch) } : {}),
      });
    } catch (err: unknown) {
      await releaseUnit();
      await undoBinding();
      // The effective-permission guard (hierarchical consent masking) runs
      // inside createAccess, where the user's stream tree is available. It
      // is a consent-downgrade violation, not a server fault → 400.
      if ((err as { code?: string } | null)?.code === 'consent-widens-offer') {
        return sendJson(res, 400, {
          error: 'invalid_scope',
          error_description: 'grantedPermissions widen the offer under the stream hierarchy — the kept subset must not grant more access than the offer',
          reason: 'consent-widens-offer',
        });
      }
      if ((err as { code?: string } | null)?.code === 'permission-level-conflict') {
        const r = await levelConflictRefusal(err, payload);
        return sendJson(res, r.status, r.body);
      }
      // Everything ticked is outside what the app asks now: a session of it
      // would hold only streams the app did not ask for.
      if ((err as { code?: string } | null)?.code === REQUEST_NO_REACH) {
        await audit('oauth.consent.refused', { clientId: payload.clientId, requestedScope: payload.scope, reason: REQUEST_NO_REACH });
        return sendJson(res, 400, {
          error: 'invalid_scope',
          error_description: 'the consent keeps none of the streams this request asks for (refuse instead)',
          reason: REQUEST_NO_REACH,
        });
      }
      // The address alias to adopt was taken meanwhile (another grant
      // adopted it, or the owner deleted it): refused like any address that
      // is not the account's to give.
      if ((err as { code?: string } | null)?.code === AUDIENCE_ACCOUNT_MISMATCH) {
        await auditAudienceRefusal(payload, 'mismatch');
        const r = consentAudienceAnswer('mismatch');
        return sendJson(res, r.status, r.body);
      }
      // The data holder (peer) refused the consent accept, e.g. the open-link
      // capability already recorded this accepter, or a consumed / invalidated
      // link. Client-correctable, not a server fault → 400 carrying the peer's
      // machine-readable reason so the client can distinguish the cases.
      if ((err as { code?: string } | null)?.code === 'cmc-accept-rejected') {
        const cmcErrorId = (err as { cmcErrorId?: string }).cmcErrorId ?? 'cmc-accept-rejected';
        return sendJson(res, 400, {
          error: 'invalid_grant',
          error_description: 'consent accept rejected: ' + cmcErrorId,
        });
      }
      // The account is full (limits.account): nothing can be granted until the
      // owner deletes something. A clear refusal, not a server fault.
      if ((err as { id?: string } | null)?.id === 'quota-exceeded') {
        await audit('oauth.consent.refused', { clientId: payload.clientId, requestedScope: payload.scope, reason: 'quota-exceeded' });
        return sendJson(res, 403, {
          error: 'access_denied',
          error_description: (err as Error).message,
          reason: 'quota-exceeded',
        });
      }
      logServerError('accept: createAccess failed', err);
      return sendJson(res, 500, {
        error: 'server_error',
        error_description: 'failed to create access',
      });
    }

    if (boundHere != null) await audit('oauth.client.account_bound', { clientId: payload.clientId, userId: session.userId });

    // One replicated row per session mint: where the token lives (no token,
    // no username in it). Never fails the consent.
    await indexSession(deps.platform, access.accessToken, {
      userId: session.userId,
      accessId: access.accessId,
      clientId: payload.clientId,
      coreId: String(deps.config.get('core:id') ?? 'single'),
      expiresAt: accessExpiresAt,
      ...(access.dataGrantAccessId != null ? { dataGrantAccessId: access.dataGrantAccessId } : {}),
      ...(synthesised != null ? { coreTokens: synthesised.coreTokens, grammarTokens: synthesised.grammarTokens } : {}),
      ...(payload.audience != null ? { audience: payload.audience } : {}),
    });

    // A registry client: the scope the consent actually granted (core tokens
    // allowed for the client plus the grammar's echo over the granted
    // permissions), not the request. An echo failure here only costs the
    // record its precision: the exchange recomputes it and refuses then.
    let grantedTokens: string[] = granted;
    if (synthesised != null) {
      try {
        grantedTokens = grantedScopeTokens(registryClient!, synthesised.coreTokens, synthesised.grammarTokens,
          access.sessionPermissions ?? access.permissions ?? grantedPermissions,
          { aliased: access.aliased === true, grantState: grantState?.value, ...(launch != null ? { launch: launchContextOf(launch) } : {}) });
      } catch (err: unknown) {
        logServerError('accept: granted scope of a registry consent could not be computed (the request is recorded)', err);
      }
    }

    // A metadata-document client's first consent makes its row permanent,
    // before any code exists for it (a provisional row is pruned without a
    // tombstone, so no code may reference one). A row gone meanwhile (a
    // sweep or a revoke): the flow restarts; the accept-time access dies by
    // its own short lifetime, as on a failed code write.
    let marked: 'marked' | 'already' | 'gone';
    try {
      marked = await recordFirstConsent(deps.platform, payload.clientId);
    } catch (err: unknown) {
      logServerError('accept: the first consent of a client metadata document could not be recorded', err);
      await releaseUnit();
      return sendJson(res, 500, { error: 'server_error', error_description: 'failed to record the consent' });
    }
    if (marked === 'gone') {
      await releaseUnit();
      return sendJson(res, 400, { error: 'invalid_request', error_description: METADATA_STALE });
    }

    // Mint code + persist with the access id so the grant can return the
    // access after PKCE verification (user is gone by then). The token is
    // NOT stored: the platform store is replicated to every core, so the
    // grant reads it back from this core's own storage by id.
    const code = generateToken();
    const codeIssuedAt = Date.now();
    const codeExpiresAt = codeIssuedAt + CODE_TTL_SECONDS * 1000;
    await setCode(deps.platform, code, {
      clientId: payload.clientId,
      issuedAt: codeIssuedAt,
      redirectUri: payload.redirectUri,
      codeChallenge: payload.codeChallenge,
      codeChallengeMethod: payload.codeChallengeMethod,
      userId: session.userId,
      scope: grantedTokens,
      expiresAt: codeExpiresAt,
      accessId: access.accessId,
      coreId: String(deps.config.get('core:id') ?? 'single'),
      ...(access.dataGrantAccessId != null ? { dataGrantAccessId: access.dataGrantAccessId } : {}),
      ...(access.permissions != null ? { permissions: access.permissions } : {}),
      ...(synthesised != null
        ? {
            kind: 'registry',
            coreTokens: synthesised.coreTokens,
            grammarTokens: synthesised.grammarTokens,
            // OpenID Connect: what the id_token needs at the exchange.
            ...(synthesised.coreTokens.includes('openid')
              ? {
                  authTime: Number.isFinite(session.authTime) ? Math.floor(session.authTime as number) : Math.floor(Date.now() / 1000),
                  ...(payload.nonce != null ? { nonce: payload.nonce } : {}),
                }
              : {}),
          }
        : {}),
      ...(payload.audience != null ? { audience: payload.audience } : {}),
      // Redeemed at this issuer only (RFC 9207), and named in the id_token.
      ...(current.perUser != null ? { issuer } : {}),
    });

    await audit('oauth.consent.granted', {
      clientId: payload.clientId,
      userId: session.userId,
      requestedScope: payload.scope,
      grantedScope: grantedTokens,
      grantedPermissions,
      accessId: access.accessId,
      ...(access.dataGrantAccessId != null ? { dataGrantAccessId: access.dataGrantAccessId } : {}),
      ...(subjectChange != null ? { subjectChange } : {}),
      ...(validationLevel != null ? { validationLevel } : {}),
      // Never the context nor the burn id.
      ...(launch != null ? { launch: true, launchId: launchIdOf(launch.burnId), ...(launch.reach != null ? { launchReach: true } : {}) } : {}),
    });

    const sep = payload.redirectUri.indexOf('?') >= 0 ? '&' : '?';
    const redirectTo = payload.redirectUri + sep +
      'code=' + encodeURIComponent(code) +
      '&state=' + encodeURIComponent(payload.state) +
      '&iss=' + encodeURIComponent(issuer);

    return sendJson(res, 200, { redirectTo });
  };
}

/** The first stream named twice (compared by canonical id), or null. */
function firstDuplicateStream (permissions: Array<Record<string, unknown>>): string | null {
  const seen = new Set<string>();
  for (const p of permissions) {
    if (typeof p.streamId !== 'string') continue;
    const id = canonicalStreamId(p.streamId);
    if (seen.has(id)) return p.streamId;
    seen.add(id);
  }
  return null;
}

function isNonEmptyString (v: unknown): boolean {
  return typeof v === 'string' && v.length > 0;
}

/**
 * Bound the offending-permissions list that gets serialised into the
 * client-facing `error_description`, so a client can't force an
 * arbitrarily large error body by submitting a huge grantedPermissions
 * array. Keeps the first few entries for diagnostics and summarises the
 * rest as a count.
 */
const MAX_OFFENDING_IN_ERROR = 20;
function summariseOffending (offending: unknown): string {
  if (!Array.isArray(offending)) return JSON.stringify(offending);
  if (offending.length <= MAX_OFFENDING_IN_ERROR) return JSON.stringify(offending);
  const head = offending.slice(0, MAX_OFFENDING_IN_ERROR);
  return JSON.stringify(head) + ` (+${offending.length - MAX_OFFENDING_IN_ERROR} more)`;
}

function sendJson (res: Response, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
