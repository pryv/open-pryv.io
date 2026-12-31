/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type { AppLike, PryvRequest } from '../_types.ts';
import type { Response, NextFunction, Application as ExpressApp } from 'express';
import * as sharedSecrets from 'shared-secrets';
import { createHandoff, parseHandoffField, tokenlessEndpointError } from './credentialHandoff.ts';
import { apiEndpointMismatch, checkApiEndpointModeOf } from './acceptedEndpoint.ts';
import type { AccessState } from './accessState.ts';
const require = createRequire(import.meta.url);
/**
 * OAuth-style access authorization routes.
 * Implements the polling flow: create request → poll → accept/refuse.
 *
 * POST /reg/access       create an access request, return its polling key
 * GET  /reg/access/:key  poll the request's state
 * POST /reg/access/:key  decide it (ACCEPTED, REFUSED or ERROR; the first decision wins)
 *
 * Also serves the invitation token check (`/access/invitationtoken/check`).
 */

const accessState = require('./accessState.ts');
const ErrorIds = require('errors').ErrorIds;
const errors = require('errors').factory;
const { reserveInvitationCheck } = require('./invitationCheckBudget.ts');
const { resolveConsentSidecar } = require('business/src/accesses/consentSidecar.ts');
const { findUnknownFeature, unknownFeatureMessage } = require('business/src/accesses/permissionSet.ts');
const { checkAcceptedGrant } = require('./consentCheck.ts');
const { checkForcedAcceptance } = require('./externalIdCheck.ts');
const { parseCmcInvites, parseCmcInviteOutcomes, reservedAccessNameRefusal } = require('./cmcInvites.ts');
const { getLogger } = require('@pryv/boiler');
const { clientIp } = require('middleware/src/clientIp.ts');
const { APIError } = require('errors');
const slugify = require('utils').slugify;
const { MIN_CHOSEN_TOKEN_LENGTH } = require('business/src/accesses/chosenToken.ts');
const { checkReturnURL } = require('business/src/auth/returnOrigins.ts');
const { parseRequesterDisplay, requesterDisplayModeOf, requesterLogoHostsOf } = require('./requesterDisplay.ts');

const logger = getLogger('routes:reg:access');

/** The external-ids service, loaded on first use (it needs the storages). */
async function externalIdsService () {
  const { getExternalIdsService } = require('business/src/external-ids/service.ts');
  return await getExternalIdsService();
}

/**
 * How a log line names an access request: the key alone fetches the granted
 * token, so it is never logged; this short digest still ties the lines of one
 * request together.
 */
function keyRef (key: string | string[]): string {
  return 'ref ' + createHash('sha256').update(String(key)).digest('hex').slice(0, 8);
}

/** Operator- and developer-facing wording for each grant refusal. The
 * reason id in `data.reason` is the machine-readable form; this is what a
 * person reads in a console. */
function consentGrantMessage (reason: string): string {
  switch (reason) {
    case 'token-invalid':
      return 'The posted token does not resolve to an access on this platform.';
    case 'not-app-access':
      return 'The posted token must belong to an app access created for this request.';
    case 'empty-grant':
      return 'The access grants nothing that was offered; refuse the request instead.';
    case 'choice-not-allowed':
      return 'This consent is all-or-nothing: the access must carry every offered permission.';
    case 'mandatory-refused':
      return 'Permissions the app marked as mandatory are missing from the access.';
    default:
      return 'The access carries permissions that were not offered to the user.';
  }
}

/**
 * Whether `candidate` (a caller-supplied auth-page URL) matches one of the
 * operator-configured `access:trustedAuthUrls` entries.
 *
 * An entry trusts: same protocol + same host(:port), and the candidate's
 * pathname must equal the entry's pathname or extend it on a `/` segment
 * boundary (so `https://a.com/auth` doesn't trust `https://a.com/auth-evil`,
 * and `https://a.com` doesn't trust `https://a.com.evil.io`). Query strings
 * are free: the page itself is what's being trusted. Only http(s) URLs are
 * considered, and URLs carrying
 * credentials (`user:pass@`) are rejected outright.
 */
function isTrustedAuthUrl (candidate: string, trustedEntries: unknown): boolean {
  if (!Array.isArray(trustedEntries) || trustedEntries.length === 0) return false;
  let url: URL;
  try { url = new URL(candidate); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  for (const entry of trustedEntries) {
    if (typeof entry !== 'string') continue;
    let trusted: URL;
    try { trusted = new URL(entry); } catch { continue; }
    if (trusted.protocol !== url.protocol) continue;
    if (trusted.host !== url.host) continue; // host includes the port
    if (url.pathname === trusted.pathname) return true;
    const prefix = trusted.pathname.endsWith('/') ? trusted.pathname : trusted.pathname + '/';
    if (url.pathname.startsWith(prefix)) return true;
  }
  return false;
}

const { USERNAME_REGEXP_STR } = require('../../schema/helpers.ts');
const USERNAME_RE = new RegExp(USERNAME_REGEXP_STR);

/**
 * `actAs` on a new request: 'allow', 'deny', or the username to preselect.
 * Returns an error message, or null when valid.
 */
function actAsError (actAs: unknown): string | null {
  if (actAs === 'allow' || actAs === 'deny') return null;
  if (typeof actAs === 'string' && USERNAME_RE.test(actAs)) return null;
  return 'actAs must be "allow", "deny" or a username';
}

/**
 * The store refuses a write it must not hold (a state over the size ceiling,
 * a field of the wrong type). Those are answers to the caller, not faults, so
 * the route turns them into a status code instead of letting them reach the
 * error middleware as a 500.
 */
function refusalOf (err: unknown): 'invalid-field' | 'too-large' | null {
  const kind = (err as { accessStateRejection?: string } | null)?.accessStateRejection;
  return kind === 'invalid-field' || kind === 'too-large' ? kind : null;
}

/** The store refused the outcome because an auth page claimed the request
 * after the route checked the decide proof against the unclaimed state. */
function isClaimedRefusal (err: unknown): boolean {
  return (err as { accessStateRejection?: string } | null)?.accessStateRejection === 'claimed';
}

/** 401, not 403: 403 on this route is the REFUSED / ERROR state. */
function respondInvalidDecideVerifier (res: Response) {
  return res.status(401).json({
    error: { id: 'invalid-decide-verifier', message: 'This access request can only be decided by the auth page session that opened it.' }
  });
}

/** The stored state carried by the store's "already decided" refusal, else null. */
function decidedStateOf (err: unknown): AccessState | null {
  const e = err as { accessStateRejection?: string; decidedState?: AccessState } | null;
  return e?.accessStateRejection === 'decided' && e.decidedState != null ? e.decidedState : null;
}

function respondRefusal (res: Response, kind: 'invalid-field' | 'too-large', err: Error) {
  if (kind === 'too-large') {
    return res.status(413).json({ error: { id: ErrorIds.PayloadTooLarge, message: err.message } });
  }
  return res.status(400).json({ error: { id: 'invalid-parameters', message: err.message } });
}

type DelegationHint = {
  isDelegatedAccess: true;
  controlledUsername: string;
  delegate: { username: string; hostSlug?: string };
};

function isShortString (value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 256;
}

/**
 * The `delegation` display hint an auth page posts with ACCEPTED when it
 * granted the access on an account the user controls. Only the known keys
 * are accepted and `controlledUsername` must name the account the access
 * lives on. Returns a clean copy, or an error message.
 */
function parseDelegationHint (value: unknown, username: unknown): DelegationHint | string {
  const message = 'delegation must be { isDelegatedAccess: true, controlledUsername, delegate: { username, hostSlug? } }';
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return message;
  const hint = value as Record<string, unknown>;
  if (Object.keys(hint).some((k) => !['isDelegatedAccess', 'controlledUsername', 'delegate'].includes(k))) return message;
  if (hint.isDelegatedAccess !== true || !isShortString(hint.controlledUsername)) return message;
  const delegate = hint.delegate as Record<string, unknown> | null;
  if (delegate == null || typeof delegate !== 'object' || Array.isArray(delegate)) return message;
  if (Object.keys(delegate).some((k) => k !== 'username' && k !== 'hostSlug')) return message;
  if (!isShortString(delegate.username)) return message;
  if (delegate.hostSlug !== undefined && !isShortString(delegate.hostSlug)) return message;
  if (hint.controlledUsername !== username) {
    return 'delegation.controlledUsername must be the username the access was granted on';
  }
  const clean: DelegationHint = {
    isDelegatedAccess: true,
    controlledUsername: hint.controlledUsername,
    delegate: { username: delegate.username }
  };
  if (delegate.hostSlug !== undefined) clean.delegate.hostSlug = delegate.hostSlug as string;
  return clean;
}

/** Default life of a decided request after a poll first reads it. */
const DEFAULT_TERMINAL_RETENTION_MS = 120 * 1000;
/** Default life of a credential hand-off secret the server creates (the
 * conversion of an inline token), in seconds. Clamped by the accept route to
 * the request's remaining life and to `sharedSecrets:maxTtl`. */
const DEFAULT_HANDOFF_TTL_S = 600;
/** Default ceiling on the access requests one core holds at once.
 *
 * Creating a request needs no credentials and it is held in the core's master
 * process for up to an hour, so without a ceiling a flood of POSTs grows that
 * process until it dies. Two ceilings bound that memory together: this count
 * and `DEFAULT_MAX_REQUEST_BYTES` per request (plus the headroom a decision
 * may add, `DECISION_HEADROOM_BYTES` in accessState.ts), so 10000 requests
 * hold at most ~240 MB of serialized state (the parsed objects the master
 * holds cost more than that figure). Both are the last line: a reverse-proxy
 * rate limit in front of `/reg/access` is what keeps a flood from reaching
 * the core at all. */
const DEFAULT_MAX_LIVE_REQUESTS = 10000;
/** Default ceiling on the size of ONE access request as created, in bytes
 * (its decision may add up to `DECISION_HEADROOM_BYTES` over it).
 *
 * The count ceiling alone bounds nothing: the body limit is
 * `uploads:maxSizeMb` (50 MB by default) and `requestedPermissions`,
 * `clientData`, `oauthState` and a consent form are stored as sent, so a few
 * hundred oversized requests would exhaust the master well under the count.
 * A request carrying permissions and a consent form is a few KB, so this
 * leaves a wide margin; operators who annotate heavily can raise it. */
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024;
/** Default ceiling on the live access requests created from one address (an
 * IPv4 address, or one /64 of IPv6) on this core.
 *
 * Without it, one caller fills the core-wide ceiling alone, at a few requests
 * per second, and every app's sign-in on the core is refused. A request
 * leaves its creator's budget once decided, removed or expired, so the
 * budget bounds sign-ins IN PROGRESS from one address. 50 leaves room for
 * many users behind one NAT. Behind a reverse proxy, the proxy must be listed
 * in `http.trustedProxies`, else every client shares the proxy's budget. */
const DEFAULT_MAX_LIVE_REQUESTS_PER_IP = 50;
/** Default life, in seconds, of a request no poll has read yet. Apps and the
 * auth page read a request right away; one nobody reads holds its place for
 * this long rather than the full request lifetime. */
const DEFAULT_UNOPENED_REQUEST_TTL_S = 600;
/** Request header carrying the poll verifier (lower case, as node exposes
 * it). A header, not a query parameter: URLs are what leaks (logs, history,
 * Referer), and the request trace prints URLs, not headers. */
const POLL_VERIFIER_HEADER = 'pryv-poll-verifier';
/** Decide proof: the auth page claims a pending request on its first read
 * with the S256 challenge of a verifier it keeps, and shows the verifier with
 * its decision. Headers for the same reason as the poll verifier. */
const DECIDE_CHALLENGE_HEADER = 'pryv-decide-challenge';
const DECIDE_VERIFIER_HEADER = 'pryv-decide-verifier';
/** The header names as the API documents them (error `data.param`). */
const DECIDE_CHALLENGE_PARAM = 'Pryv-Decide-Challenge';

export default function (expressApp: ExpressApp, app: AppLike) {
  // Read per request, so a config change (or a test override) applies.
  // 0 disables the shortening: the state then lives its full request TTL.
  function terminalRetentionMs (): number {
    const value = app.config.get('access:terminalRetentionMs');
    return typeof value === 'number' && value >= 0 ? value : DEFAULT_TERMINAL_RETENTION_MS;
  }

  // Read per request, same reason as terminalRetentionMs. 0 disables the
  // ceiling; a negative value is not a way to ask for anything, so it falls
  // back to the default rather than silently disabling it.
  function maxLiveRequests (): number {
    const value = app.config.get('access:maxLiveRequests');
    return typeof value === 'number' && value >= 0 ? value : DEFAULT_MAX_LIVE_REQUESTS;
  }

  // Read per request, same reason as terminalRetentionMs. 0 disables it.
  function maxRequestBytes (): number {
    const value = app.config.get('access:maxRequestBytes');
    return typeof value === 'number' && value >= 0 ? value : DEFAULT_MAX_REQUEST_BYTES;
  }

  // Read per request, same reason as terminalRetentionMs. 0 disables the
  // per-address budget; a negative value falls back to the default.
  function maxLiveRequestsPerIp (): number {
    const value = app.config.get('access:maxLiveRequestsPerIp');
    return typeof value === 'number' && value >= 0 ? value : DEFAULT_MAX_LIVE_REQUESTS_PER_IP;
  }

  // Read per request, same reason as terminalRetentionMs. 0 disables the
  // shorter life: an unread request then lives the full request lifetime.
  function unopenedRequestTtlSeconds (): number {
    const value = app.config.get('access:unopenedRequestTtl');
    return typeof value === 'number' && value >= 0 ? value : DEFAULT_UNOPENED_REQUEST_TTL_S;
  }

  // Read per request, same reason as terminalRetentionMs. When true, only a
  // read by the auth page (`?authPage=1`) opens a pending request; the app's
  // own polls no longer give it its full lifetime.
  function openedOnlyByAuthPage (): boolean {
    return app.config.get('access:openedOnlyByAuthPage') === true;
  }

  // Read per request, same reason as terminalRetentionMs. When true, a
  // request without `pollChallenge` is refused.
  function requirePollChallenge (): boolean {
    return app.config.get('access:requirePollChallenge') === true;
  }

  // Read per request, same reason as terminalRetentionMs. When true, a
  // decision on a request no auth page claimed is refused.
  function requireDecideProof (): boolean {
    return app.config.get('access:requireDecideProof') === true;
  }

  // Read per request, same reason as terminalRetentionMs.
  function handoffTtlSeconds (): number {
    const value = app.config.get('access:handoffTtl');
    return typeof value === 'number' && value > 0 ? value : DEFAULT_HANDOFF_TTL_S;
  }

  /**
   * The ACCEPTED body, shared by the poll (GET) and the accept response
   * (POST). A hand-off state carries a one-time `handoff` key and NO token
   * (the token moved into the secret); an inline state carries the token.
   * `delegation` is a non-secret display hint that rides at the top level in
   * either shape.
   */
  function acceptedBody (state: Record<string, unknown>): Record<string, unknown> {
    const body: Record<string, unknown> = {
      status: 'ACCEPTED',
      username: state.username,
      apiEndpoint: state.apiEndpoint
    };
    if (state.handoff != null) body.handoff = state.handoff;
    else body.token = state.token;
    if (state.delegation != null) body.delegation = state.delegation;
    // What the page did with each consent invite of the request (a hint: the
    // requester learns the truth from its own inbox).
    if (state.cmcInviteOutcomes != null) body.cmcInvites = state.cmcInviteOutcomes;
    // The user declined to link the request's external id (a hint).
    if (state.externalIdDeclined === true) body.externalIdDeclined = true;
    return body;
  }

  /**
   * POST /reg/access: create a new access request (no credentials). 201 with
   * the key and URLs; 400 on a malformed field; 413 over
   * `access:maxRequestBytes`; 429 with Retry-After when the creator's address
   * or the core holds too many live requests.
   */
  expressApp.post('/reg/access', async (req: PryvRequest, res: Response, next: NextFunction) => {
    try {
      const { requestingAppId, requestedPermissions } = req.body;

      if (!requestingAppId || typeof requestingAppId !== 'string') {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'Missing or invalid requestingAppId' }
        });
      }
      if (!Array.isArray(requestedPermissions) || requestedPermissions.length === 0) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'Missing or invalid requestedPermissions' }
        });
      }
      // Feature permission names are a closed set: an unknown one is refused
      // here, where the app sees it, rather than in the person's popup. The
      // only permission check of a request without `consent` sidecar.
      const unknownFeature = findUnknownFeature(requestedPermissions);
      if (unknownFeature != null) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: unknownFeatureMessage(unknownFeature.feature) }
        });
      }

      // The optional `consent` sidecar carries the per-entry annotations
      // (`mandatory`, `optIn`) beside the plain entries, and is resolved
      // here into the consent form the auth page and the ACCEPTED check
      // both read. A request without it runs no other validation (beyond
      // the feature names above) and is processed as before consent forms
      // existed.
      let consentForm;
      // `!= null`, not `!== undefined`: a client that serialises an absent
      // option as `null` degrades on an older core (which ignores the
      // unknown field) and must not fail here instead.
      if (req.body.consent != null) {
        try {
          consentForm = resolveConsentSidecar(requestedPermissions, req.body.consent);
        } catch (err: unknown) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: (err as Error)?.message ?? String(err) }
          });
        }
      }

      // Same `!= null` rule as `consent`: an absent option serialised as
      // null is "not sent".
      if (req.body.actAs != null) {
        const message = actAsError(req.body.actAs);
        if (message != null) {
          return res.status(400).json({ error: { id: 'invalid-parameters', message } });
        }
      }

      // The app requires the access to be granted for an account the user
      // manages, never for the signed-in account itself. A hint for the
      // trusted auth page, like `actAs`: the core cannot verify it (it does
      // not know the user's managed accounts) and does not enforce it. It
      // requires `actAs` ('allow' or a username), so an older page that does
      // not know the field still offers the account chooser rather than
      // skipping the step; `'deny'` contradicts it. `false` is "not sent".
      let actAsManagedOnly: true | undefined;
      if (req.body.actAsManagedOnly != null) {
        if (typeof req.body.actAsManagedOnly !== 'boolean') {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'actAsManagedOnly must be a boolean' }
          });
        }
        if (req.body.actAsManagedOnly === true) {
          if (req.body.actAs == null || req.body.actAs === 'deny') {
            return res.status(400).json({
              error: { id: 'invalid-parameters', message: "actAsManagedOnly requires actAs 'allow' or a username" }
            });
          }
          actAsManagedOnly = true;
        }
      }

      // Delivery mode. Absent means today's inline delivery. The only value
      // the server understands is 'shared-secret'; anything else fails loud
      // (the authUrl precedent) rather than degrading silently. The 201 echo
      // below is the app's detection signal, same as `consent`.
      let credentialHandoff: 'shared-secret' | undefined;
      if (req.body.credentialHandoff != null) {
        if (req.body.credentialHandoff !== 'shared-secret') {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: "credentialHandoff must be 'shared-secret'" }
          });
        }
        credentialHandoff = 'shared-secret';
      }

      // Consent invites the user answers with the access. Same `!= null`
      // rule as `consent`; the 201 echo is the app's detection signal.
      let cmcInvites;
      if (req.body.cmcInvites != null) {
        cmcInvites = parseCmcInvites(req.body.cmcInvites);
        if (typeof cmcInvites === 'string') {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: cmcInvites } });
        }
        const reservedName = reservedAccessNameRefusal(cmcInvites);
        if (reservedName != null) return res.status(400).json({ error: reservedName });
      }

      // External id the app wants linked to the account that signs in. Same
      // `!= null` rule; the errors name the field, never the value.
      let externalId;
      if (req.body.externalId != null) {
        try {
          const field = await (await externalIdsService()).parseFlowField(req.body.externalId);
          externalId = { namespace: field.namespace, label: field.label, blindedValue: field.blindedValue, mode: field.mode };
        } catch (err) {
          if (!(err instanceof APIError)) throw err;
          const apiErr = err as { id: string, message: string, httpStatus?: number, data?: unknown };
          return res.status(apiErr.httpStatus ?? 400).json({ error: { id: apiErr.id, message: apiErr.message, data: apiErr.data } });
        }
      }

      // Name, logo and purpose the app declares for itself, shown by the auth
      // page as a claim. Same `!= null` rule; malformed is refused (naming the
      // key, never the value), not allowed is dropped: a logo off the
      // `access:logoHosts` list, or everything when the operator mode is `off`.
      // The 201 echo below says what was kept.
      let requesterDisplay;
      if (req.body.requesterDisplay != null) {
        const parsed = parseRequesterDisplay(req.body.requesterDisplay, {
          mode: requesterDisplayModeOf(app.config.get('access:requesterDisplay')),
          logoHosts: requesterLogoHostsOf(app.config.get('access:logoHosts'))
        });
        if (parsed.error != null) {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: parsed.error } });
        }
        requesterDisplay = parsed.value;
      }

      // A token the app chooses is applied by the auth page through
      // accesses.create, which refuses one under its floor: refuse it here,
      // before the user signs in and consents for nothing.
      if (req.body.token != null) {
        const chosen = typeof req.body.token === 'string' ? slugify(req.body.token) as string : '';
        if (chosen.length < MIN_CHOSEN_TOKEN_LENGTH) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: `token must be a string of at least ${MIN_CHOSEN_TOKEN_LENGTH} characters (after slugification); omit it to get a generated one` }
          });
        }
      }

      // The return address is stored as sent and never changed afterwards,
      // and auth pages navigate to it: check its shape, and its origin when
      // the operator bound this app id (access:returnOrigins). Refused here,
      // before the user signs in and consents for a redirect that must fail.
      const returnURLError = checkReturnURL(app.config.get('access:returnOrigins'), requestingAppId, req.body.returnURL);
      if (returnURLError != null) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: returnURLError, data: { param: 'returnURL' } }
        });
      }

      // Poll proof: the S256 challenge of a verifier the app keeps. With it,
      // the granted credential is served only to a poll that shows the
      // verifier, so the key alone (it travels in URLs) no longer fetches it.
      // Same `!= null` rule as `consent`; the 201 echo is the app's detection
      // signal. `plain` is not offered.
      let pollChallenge: string | undefined;
      if (req.body.pollChallenge != null) {
        if (!accessState.isPollChallenge(req.body.pollChallenge)) {
          return res.status(400).json({
            error: {
              id: 'invalid-parameters',
              message: 'pollChallenge must be the base64url (no padding) SHA-256 of the verifier: 43 characters of A-Z a-z 0-9 - _',
              data: { param: 'pollChallenge' }
            }
          });
        }
        pollChallenge = req.body.pollChallenge;
      }
      if (req.body.pollChallengeMethod != null) {
        if (pollChallenge == null || req.body.pollChallengeMethod !== 'S256') {
          return res.status(400).json({
            error: {
              id: 'invalid-parameters',
              message: "pollChallengeMethod must be 'S256', sent with pollChallenge",
              data: { param: 'pollChallengeMethod' }
            }
          });
        }
      }
      if (pollChallenge == null && requirePollChallenge()) {
        return res.status(400).json({
          error: {
            id: 'poll-challenge-required',
            message: 'This core requires a pollChallenge on every access request (access:requirePollChallenge); use a client that sends one.',
            data: { param: 'pollChallenge' }
          }
        });
      }

      const { key, state, expiresAt } = accessState.buildState({
        ...req.body,
        consent: consentForm,
        actAs: req.body.actAs ?? undefined,
        actAsManagedOnly,
        credentialHandoff,
        cmcInvites,
        externalId,
        requesterDisplay,
        pollChallenge
      }, { unopenedTtlMs: unopenedRequestTtlSeconds() * 1000 });
      // The creator's address bucket, when a per-address budget applies. The
      // address honours `http.trustedProxies` only, so a forged
      // X-Forwarded-For from anyone else does not buy a fresh budget.
      const perIpMax = maxLiveRequestsPerIp();
      const ipRef: string | null = perIpMax > 0 ? accessState.ipRefOf(clientIp(req)) : null;
      if (ipRef != null) state.ipRef = ipRef;

      // Build poll URL from the LOCAL core's URL: accessState is stored
      // per core (core-local store, never replicated), so every poll GET
      // must hit the same core that served the POST. Using the
      // cluster-wide `service.register` URL (e.g. https://reg.pryv.me/...)
      // would round-robin across cores and cause `unknown-access-key`.
      //
      const serviceInfo = (app.config.get('service') || {}) as Record<string, unknown> & { register?: string; api?: string };
      const coreUrl = app.config.get('core:url') as string | undefined;
      // Every base may be configured with or without a trailing slash:
      // normalize to exactly one so the poll URL is never
      // `https://core.x//reg/...` nor `https://reg.xaccess/...`.
      const withSlash = (u: string): string => (u.endsWith('/') ? u : u + '/');
      let coreUrlSlash = coreUrl ? withSlash(coreUrl) : null;
      // Multi-core without an explicit core:url (DNS-derived core URLs):
      // the register URL spans every core, so derive this core's own URL.
      if (coreUrlSlash == null && app.config.get('core:isSingleCore') === false) {
        const { getPlatform } = require('platform');
        const platform = await getPlatform();
        const self = platform.coreIdToUrl(platform.coreId);
        if (typeof self === 'string' && /^https?:\/\//.test(self)) coreUrlSlash = withSlash(self);
      }
      const pollBase = coreUrlSlash ? coreUrlSlash + 'reg/' : withSlash(serviceInfo.register || '/reg/');
      const pollUrl = pollBase + 'access/' + key;

      // Build the popup auth-UI URL as `authUrl`. SDKs open this in a popup
      // for the user to sign in. Base URL comes from `access:defaultAuthUrl`
      // in config: operators deploy app-web-user-account (or an equivalent
      // auth UI) at that address and set the config. Without it (and without
      // a trusted `authUrl` below), `authUrl` is null.
      //
      // Apps may request their OWN auth page via `authUrl` in the body,
      // honored only when it matches an operator-configured
      // `access:trustedAuthUrls` entry (this endpoint is unauthenticated;
      // an open `authUrl` passthrough would be a phishing/redirect vector).
      // An untrusted value is rejected loudly rather than silently falling
      // back: silent behaviour here has already cost integrators debugging
      // sessions.
      const defaultAuthUrl = app.config.get('access:defaultAuthUrl') as string | undefined;
      let authUrlBase = defaultAuthUrl;
      const clientAuthUrl = req.body.authUrl;
      if (clientAuthUrl != null) {
        const trustedAuthUrls = app.config.get('access:trustedAuthUrls');
        if (typeof clientAuthUrl !== 'string' || !isTrustedAuthUrl(clientAuthUrl, trustedAuthUrls)) {
          return res.status(400).json({
            error: {
              id: 'invalid-parameters',
              message: 'authUrl does not match any access:trustedAuthUrls entry' +
                (Array.isArray(trustedAuthUrls) && trustedAuthUrls.length > 0 ? '' : ' (none configured)')
            }
          });
        }
        authUrlBase = clientAuthUrl;
      }
      let authUrl: string | null = null;
      if (authUrlBase) {
        const sep = authUrlBase.indexOf('?') >= 0 ? '&' : '?';
        const params = [
          'lang=' + encodeURIComponent(req.body.languageCode || 'en'),
          'key=' + encodeURIComponent(key),
          'requestingAppId=' + encodeURIComponent(requestingAppId),
          'poll=' + encodeURIComponent(pollUrl),
          'poll_rate_ms=' + state.poll_rate_ms,
          'serviceInfo=' + encodeURIComponent(serviceInfo.api ? (serviceInfo.register || '') + 'service/info' : '')
        ];
        if (state.returnURL) params.push('returnURL=' + encodeURIComponent(state.returnURL));
        if (state.oauthState) params.push('oauthState=' + encodeURIComponent(state.oauthState));
        authUrl = authUrlBase + sep + params.join('&');
      }

      // Stash pollUrl + authUrl on state so GET /reg/access/:key can echo
      // them back verbatim (lib-js rehydrates state from the poll body).
      state.pollUrl = pollUrl;
      state.authUrl = authUrl;

      // Persist the fully-built state once: buildState only prepared the
      // shape; we write it here, after the URLs are computed. The write
      // carries both ceilings: how many requests this core holds (so the
      // count and the write cannot be raced apart) and how large one may be
      // (what an app sends is stored as sent, under a body limit of
      // megabytes). An unauthenticated caller must not be able to fill the
      // core's memory with pending requests, by number or by size.
      // The per-address budget is taken first and given back if the core
      // refuses the request, so one caller cannot fill the core-wide ceiling
      // alone and refuse every other app's sign-in.
      if (ipRef != null && !(await accessState.reserveIpPlace(ipRef, key, expiresAt, perIpMax))) {
        res.set('Retry-After', '60');
        return res.status(429).json({
          error: {
            id: ErrorIds.TooManyRequests,
            message: 'Too many access requests are pending from this address. Please retry later.'
          }
        });
      }
      let stored: boolean;
      try {
        stored = await accessState.persistNew(key, state, expiresAt, maxLiveRequests(), maxRequestBytes());
      } catch (err) {
        if (ipRef != null) await accessState.releaseIpPlace(ipRef, key);
        const refusal = refusalOf(err);
        if (refusal != null) return respondRefusal(res, refusal, err as Error);
        throw err;
      }
      if (!stored && ipRef != null) await accessState.releaseIpPlace(ipRef, key);
      if (!stored) {
        // Says neither the ceiling nor how close the caller got. The drain
        // rate is unknown (requests leave as users decide them, or on
        // expiry), so Retry-After is a flat, honest minute.
        res.set('Retry-After', '60');
        return res.status(429).json({
          error: {
            id: ErrorIds.TooManyRequests,
            message: 'Too many access requests are pending on this core. Please retry later.'
          }
        });
      }

      // Calling-app surface: only the fields the SDK needs to drive
      // the flow. The auth UI gets richer state from GET /reg/access/:key
      // (and from query parameters on `authUrl`). Service metadata
      // belongs at `/service/info`: clients fetch it from there.
      const created: Record<string, unknown> = {
        status: state.status,
        key,
        authUrl,
        poll: pollUrl,
        poll_rate_ms: state.poll_rate_ms
      };
      // Echoed ONLY for an annotated request. This is also the app's
      // detection signal: a server that understood the sidecar says so
      // here, an older one simply does not, and the flow degrades to
      // all-or-nothing rather than failing.
      if (state.consent !== undefined) created.consent = state.consent;
      // Echoed only when the server understood the delivery mode; an older
      // core drops the field and echoes nothing, which is how a new client
      // learns it will get inline delivery instead.
      if (state.credentialHandoff !== undefined) created.credentialHandoff = state.credentialHandoff;
      // Echoed only when sent and understood: an older core drops the field.
      if (state.cmcInvites !== undefined) created.cmcInvites = state.cmcInvites;
      // Echoed only when sent and true: the app's detection signal, an older
      // core drops the field and echoes nothing.
      if (state.actAsManagedOnly === true) created.actAsManagedOnly = true;
      // Echoed without the value when sent and understood (detection signal).
      if (state.externalId !== undefined) created.externalId = { namespace: state.externalId.namespace, mode: state.externalId.mode };
      // Echoed in its stored form only when kept (detection signal): absent on
      // an older core or with `access:requesterDisplay: off`, and without
      // `logoUri` when the logo host is not listed.
      if (state.requesterDisplay !== undefined) created.requesterDisplay = state.requesterDisplay;
      // Echoed only when the challenge was stored (detection signal): an older
      // core drops the field and echoes nothing, and the app then sends no
      // verifier on its polls.
      if (state.pollChallenge !== undefined) created.pollChallengeMethod = 'S256';
      res.status(201).json(created);
    } catch (err) { next(err); }
  });

  /**
   * GET /reg/access/:key: poll the access request's state. Answers with the
   * state's own status code (201 pending, 200 ACCEPTED, 403 REFUSED or
   * ERROR), or 400 `unknown-access-key` for an unknown or expired key. With
   * `Pryv-Decide-Challenge` on a pending request: claims it (echo
   * `decideChallengeMethod`), 409 `access-request-claimed` when another
   * challenge holds it, 400 when malformed.
   */
  expressApp.get('/reg/access/:key', async (req: PryvRequest, res: Response, next: NextFunction) => {
    try {
      let state: AccessState | null = await accessState.get(req.params.key);
      if (!state) {
        return res.status(400).json({
          error: { id: 'unknown-access-key', message: 'Unknown or expired access key' }
        });
      }

      // Poll proof. On a request created with a challenge, a verifier that is
      // shown must match, whatever the state (a 401 changes nothing in the
      // request: the verifier has 256 bits, and burning the request on a
      // mismatch would let a key holder kill it). Ignored on a request
      // without a challenge. The value is never logged.
      const challenged = state.pollChallenge != null;
      const shownVerifier = req.headers[POLL_VERIFIER_HEADER];
      let verified = false;
      if (challenged && shownVerifier !== undefined) {
        if (!accessState.verifiesPollChallenge(state, shownVerifier)) {
          logger.info('poll verifier mismatch on access request ' + keyRef(req.params.key));
          return res.status(401).json({
            error: { id: 'invalid-poll-verifier', message: 'The poll verifier does not match this access request.' }
          });
        }
        verified = true;
      }

      // Decide proof: the auth page claims a pending request on its first
      // read. The first challenge binds it; the same one again is echoed (a
      // reload); another one is refused with 409, the request unchanged. On a
      // decided request the header is ignored. The value is never logged.
      const claimHeader = req.headers[DECIDE_CHALLENGE_HEADER];
      let claimed = false;
      if (claimHeader !== undefined && state.status === 'NEED_SIGNIN') {
        if (!accessState.isChallenge(claimHeader)) {
          return res.status(400).json({
            error: {
              id: 'invalid-parameters',
              message: DECIDE_CHALLENGE_PARAM + ' must be the base64url (no padding) SHA-256 of the verifier: 43 characters of A-Z a-z 0-9 - _',
              data: { param: DECIDE_CHALLENGE_PARAM }
            }
          });
        }
        const outcome = await accessState.claim(req.params.key, state, claimHeader);
        if (outcome.kind === 'unknown') {
          return res.status(400).json({
            error: { id: 'unknown-access-key', message: 'Unknown or expired access key' }
          });
        }
        if (outcome.kind === 'other') {
          logger.info('claim refused on access request ' + keyRef(req.params.key) + ': already claimed');
          return res.status(409).json({
            error: { id: 'access-request-claimed', message: 'This access request was already opened by another auth page session.' }
          });
        }
        // 'decided': a decision landed meanwhile; served as any decided read.
        state = outcome.state as AccessState;
        claimed = outcome.kind !== 'decided';
      }

      // An accepted request with a challenge, polled without the verifier:
      // the outcome only, no credential, and the retention window does not
      // start (the requester still has to collect it).
      const withheld = challenged && !verified && state.status === 'ACCEPTED';

      const response: Record<string, unknown> = {
        status: state.status
      };

      if (state.status === 'NEED_SIGNIN') {
        // Embed service metadata only on NEED_SIGNIN polls: that's where
        // the auth UI loads it during init. Later polls (lib-js polling
        // for ACCEPTED) don't need it; clients can hit `/service/info`
        // directly.
        response.serviceInfo = app.config.get('service') || {};
        response.key = state.key;
        response.requestingAppId = state.requestingAppId;
        response.requestedPermissions = state.requestedPermissions;
        response.poll = state.pollUrl || null;
        response.authUrl = state.authUrl || null;
        response.poll_rate_ms = state.poll_rate_ms;
        response.lang = state.languageCode || 'en';
        response.returnURL = state.returnURL;
        response.oauthState = state.oauthState;
        response.clientData = state.clientData;
        // Only for an annotated request, and absent (not null) otherwise,
        // so an un-annotated poll body is unchanged byte for byte and an
        // auth page that does not know the field keeps working:
        // `requestedPermissions` above stays plain and complete.
        if (state.consent !== undefined) response.consent = state.consent;
        // Access-creation parameters the app asked for, which the auth page
        // passes to accesses.create (and app-web-auth3 displays). Absent
        // when the app did not send them.
        if (state.deviceName != null) response.deviceName = state.deviceName;
        if (state.expireAfter != null) response.expireAfter = state.expireAfter;
        if (state.token != null) response.token = state.token;
        // Who the app wants the access for; absent when it did not say.
        if (state.actAs != null) response.actAs = state.actAs;
        // Only an account the user manages may receive the access. Absent otherwise.
        if (state.actAsManagedOnly === true) response.actAsManagedOnly = true;
        // Delivery mode, so the auth UI can decide whether to create the
        // secret itself (shape H) or post the token inline. Absent otherwise.
        if (state.credentialHandoff != null) response.credentialHandoff = state.credentialHandoff;
        // Consent invites the page shows next to the app access. Absent otherwise.
        if (state.cmcInvites != null) response.cmcInvites = state.cmcInvites;
        // The external id to link, with the namespace's display label. The
        // one place the blinded value goes back: the auth page needs it to
        // look the id up and to claim it for the account that signs in.
        // The label was read once, when the request was created.
        if (state.externalId != null) response.externalId = state.externalId;
        // The identity the app declared, for the auth page to show as a claim.
        // Absent otherwise, and on every poll after the decision.
        if (state.requesterDisplay != null) response.requesterDisplay = state.requesterDisplay;
        // Only to the read that carried the challenge the request is bound
        // to: "send the verifier with your decision". The page's detection
        // signal (an older core ignores the header and echoes nothing).
        if (claimed) response.decideChallengeMethod = 'S256';
      } else if (withheld) {
        // "Accepted; show the verifier to collect."
        response.pollChallengeMethod = 'S256';
      } else if (state.status === 'ACCEPTED') {
        // Either a one-time `handoff` key (no token here) or the inline
        // token; `delegation` rides at the top level in either shape.
        // `accessInfo().delegation` on the token is the authoritative answer.
        Object.assign(response, acceptedBody(state));
      } else if (state.status === 'REFUSED' || state.status === 'ERROR') {
        response.reasonId = state.reasonId;
        response.message = state.message;
      }

      // First read of a decided outcome starts the retention window: the
      // credential stays readable briefly (clients poll it more than once),
      // then the key is gone, instead of lingering for the full request TTL.
      if (!withheld) await accessState.markDelivered(req.params.key, state, terminalRetentionMs());
      // First read of a pending request gives it its full lifetime: any
      // read, or with `access:openedOnlyByAuthPage` only the auth page's. A
      // claim already opened it, whatever that setting says.
      if (!claimed && (!openedOnlyByAuthPage() || req.query.authPage === '1')) {
        await accessState.markOpened(req.params.key, state);
      }

      res.status(state.code).json(response);
    } catch (err) { next(err); }
  });

  /**
   * POST /reg/access/:key: decide the access request (ACCEPTED, REFUSED or
   * ERROR). A malformed post answers 400 and leaves the request pending; a
   * different decision on a decided request answers 409 (see answerDecided).
   * A claimed request needs `Pryv-Decide-Verifier` (401 otherwise), see
   * decideProofRefusal.
   */
  expressApp.post('/reg/access/:key', async (req: PryvRequest, res: Response, next: NextFunction) => {
    try {
      const { status } = req.body;

      // There is no REDIRECTED outcome: a request stays on the core that
      // created it (the poll URL is that core's own), and a credential for an
      // account on another core travels by the shared-secret hand-off.
      if (!status || !['ACCEPTED', 'REFUSED', 'ERROR'].includes(status)) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'status must be ACCEPTED, REFUSED or ERROR' }
        });
      }

      // Load the pending request once: the accept shape rules depend on
      // whether it asked for a credential hand-off and whether it carried a
      // consent form.
      const pending = await accessState.get(req.params.key);
      if (!pending) {
        return res.status(400).json({
          error: { id: 'unknown-access-key', message: 'Unknown or expired access key' }
        });
      }
      // Decide proof, before anything else is read from the request or the
      // body: a request an auth page claimed is decided (first decision and
      // replay alike) only by a post that shows its verifier; with
      // `access:requireDecideProof`, an unclaimed request is not decided at
      // all. A refusal leaves the request as it was.
      const proofRefusal = decideProofRefusal(req, pending);
      if (proofRefusal != null) return proofRefusal(res);
      // The first decision wins (see answerDecided).
      if (accessState.TERMINAL_STATUSES.includes(pending.status)) {
        return answerDecided(res, pending, status);
      }

      const hasHandoffField = req.body.handoff != null;
      const hasToken = typeof req.body.token === 'string' && req.body.token !== '';
      const wantsHandoff = pending.credentialHandoff === 'shared-secret';
      const isDelegatedGrant = req.body.delegation != null;
      // Forced mode: only the account holding the request's external id may
      // receive the credential (checked below, after the consent check).
      const isForced = pending.externalId?.mode === 'forced';
      // Set when the posted apiEndpoint is not the account's and the check
      // only logs: the warning is written once the outcome is.
      let endpointMismatch: string | null = null;

      // A hand-off describes an accepted grant only (like the delegation hint).
      // Refuse it on any other status BEFORE anything is written: `handoff` is
      // an updatable field, so a REFUSED/ERROR post carrying one would
      // otherwise store an unvalidated object in the decided state.
      if (hasHandoffField && status !== 'ACCEPTED') {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'handoff is only valid with status ACCEPTED' }
        });
      }

      if (status === 'ACCEPTED') {
        // username is always required (both shapes): it looks up the access,
        // and a non-string would fault deep in the loader rather than being
        // reported as the malformed request it is.
        if (typeof req.body.username !== 'string' || req.body.username === '') {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'ACCEPTED requires a username' }
          });
        }
        // Exactly one credential shape: the inline token, or a hand-off key,
        // never both and never neither. "Both" is what would let a
        // half-migrated UI leak a token beside a hand-off; check the token by
        // presence (not just a valid string) so a non-string token cannot ride
        // alongside a hand-off unnoticed.
        if (hasHandoffField && req.body.token != null) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'ACCEPTED must carry either token (inline) or handoff, not both' }
          });
        }
        if (!hasHandoffField && !hasToken) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'ACCEPTED requires a token or a handoff' }
          });
        }
        // A UI-created hand-off (shape H) is accepted only when the request
        // asked for it, is NOT a consent-form request (the grant check needs
        // the token, so those post inline and the server converts), and is NOT
        // a delegated grant (a delegation-derived token may not create the
        // secret, so those deliver inline). Each refusal leaves the request
        // NEED_SIGNIN so the page can post again.
        if (hasHandoffField) {
          if (!wantsHandoff) {
            return res.status(400).json({
              error: { id: 'invalid-parameters', message: 'handoff is only valid when the request set credentialHandoff' }
            });
          }
          if (pending.consent != null) {
            return res.status(400).json({
              error: { id: 'invalid-parameters', message: 'a consent-form request cannot use a UI-created handoff; post the token inline' }
            });
          }
          if (isDelegatedGrant) {
            return res.status(400).json({
              error: { id: 'invalid-parameters', message: 'a delegated grant cannot use a UI-created handoff; post the token inline' }
            });
          }
          // The forced external-id check needs the token, as the consent check does.
          if (isForced) {
            return res.status(400).json({
              error: { id: 'invalid-parameters', message: 'a request with a forced external id cannot use a UI-created handoff; post the token inline' }
            });
          }
        }
        // The poll serves `apiEndpoint` to the app, which then talks to it:
        // compare it with the platform's endpoint for `username` before any
        // check reads an access or a secret is created. `access:checkApiEndpoint`
        // 'enforce' refuses a mismatch; 'log' (default) stores it as posted
        // and leaves a warning naming the request and the reason class only,
        // once the outcome is written (a post refused later logs nothing).
        if (req.body.apiEndpoint != null) {
          const mismatch = apiEndpointMismatch(req.body.apiEndpoint, req.body.username, app.config.get('service:api'));
          if (mismatch != null) {
            if (checkApiEndpointModeOf(app.config.get('access:checkApiEndpoint')) === 'enforce') {
              return res.status(400).json({
                error: {
                  id: 'invalid-parameters',
                  message: "apiEndpoint must be the platform's API endpoint of the account (" + mismatch + ' differs)',
                  data: { param: 'apiEndpoint' }
                }
              });
            }
            endpointMismatch = mismatch;
          }
        }
      }

      // The `delegation` hint only describes an accepted grant. Validated
      // before anything is written, so a bad post leaves the request
      // pending and the page can post again.
      let update: Record<string, unknown> = req.body;
      if (req.body.delegation != null) {
        if (status !== 'ACCEPTED') {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'delegation is only valid with status ACCEPTED' }
          });
        }
        const hint = parseDelegationHint(req.body.delegation, req.body.username);
        if (typeof hint === 'string') {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: hint } });
        }
        update = { ...req.body, delegation: hint };
      } else if (req.body.delegation === null) {
        update = { ...req.body, delegation: undefined };
      }

      // The outcome of each consent invite: an accepted grant only, one entry
      // per invite of the request, checked before anything is written. Stored
      // apart from the app's `cmcInvites`, which the poster cannot change.
      let cmcInviteOutcomes;
      if (req.body.cmcInvites != null) {
        if (status !== 'ACCEPTED') {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'cmcInvites is only valid with status ACCEPTED' }
          });
        }
        cmcInviteOutcomes = parseCmcInviteOutcomes(req.body.cmcInvites, pending.cmcInvites);
        if (typeof cmcInviteOutcomes === 'string') {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: cmcInviteOutcomes } });
        }
      }
      // The stored name is never read from the body: whatever the poster put
      // under `cmcInviteOutcomes` is dropped here, validated outcomes or nothing.
      update = { ...update, cmcInviteOutcomes };

      // The user declined to link the request's external id: only `true`,
      // only on an accepted grant, only when the request carried an id.
      if (req.body.externalIdDeclined != null) {
        if (req.body.externalIdDeclined !== true || status !== 'ACCEPTED' || pending.externalId == null) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'externalIdDeclined must be true, with status ACCEPTED, on a request that carries an externalId' }
          });
        }
        // Forced mode has no link question to decline.
        if (isForced) {
          return res.status(400).json({
            error: { id: 'invalid-parameters', message: 'externalIdDeclined is not valid on a request with a forced external id' }
          });
        }
      }
      // Carried on every accepted shape below (inline, or rebuilt for a hand-off).
      const externalIdDeclined: true | undefined = req.body.externalIdDeclined === true ? true : undefined;

      // A request created with a consent form is the only one whose
      // ACCEPTED is checked: the server reads the access the page just
      // minted and asks whether it matches what the user was offered.
      // Without a form there is nothing to check against (the rule would
      // be "grant everything"), so the endpoint keeps its long-standing
      // opaque-token contract for every other integrator UI. A consent-form
      // request always posts the token inline (shape H is refused above), so
      // the token is present here.
      if (status === 'ACCEPTED' && pending.consent != null) {
        const outcome = await checkAcceptedGrant({
          app,
          username: req.body.username,
          token: req.body.token,
          consentForm: pending.consent
        });
        if (!outcome.ok && outcome.kind === 'grant') {
          // The state is deliberately left untouched: still NEED_SIGNIN,
          // so the page can correct the grant and post again.
          return res.status(400).json({
            error: {
              id: 'invalid-consent-grant',
              message: consentGrantMessage(outcome.reason),
              data: {
                reason: outcome.reason,
                ...(outcome.offending != null ? { offending: outcome.offending } : {})
              }
            }
          });
        }
        if (!outcome.ok) {
          // Could not perform the check. Never a pass (that would be a
          // consent bypass) and never an opaque 500: the operator is
          // told which of the three it was, in the log and in the body.
          logger.error('consent check unavailable on access request ' + keyRef(req.params.key) +
            ' (' + outcome.reason + '): ' + (outcome.detail ?? ''));
          return res.status(503).json({
            error: {
              id: 'consent-check-unavailable',
              message: 'The consent grant could not be verified by this server. ' +
                'The access request is unchanged; retry shortly.',
              data: { reason: outcome.reason }
            }
          });
        }
      }

      // Forced external id: the credential goes to the holder only. After the
      // consent check, before any hand-off secret exists; the state stays
      // NEED_SIGNIN on a refusal so the page can sign in as the holder.
      if (status === 'ACCEPTED' && isForced && pending.externalId != null) {
        const outcome = await checkForcedAcceptance({
          app,
          username: req.body.username,
          token: req.body.token,
          externalId: { namespace: pending.externalId.namespace, blindedValue: pending.externalId.blindedValue },
          ip: clientIp(req)
        });
        if (!outcome.ok && outcome.kind === 'over-budget') {
          return next(errors.tooManyAttempts(outcome.retryAfter, {
            message: `Too many external-id lookups or refused claims from this address; retry in ${outcome.retryAfter} s.`,
            data: { retryAfterSeconds: outcome.retryAfter }
          }));
        }
        if (!outcome.ok && outcome.kind === 'mismatch') {
          return res.status(400).json({
            error: {
              id: 'external-id-mismatch',
              message: outcome.reason === 'token-invalid'
                ? 'The access does not belong to this account.'
                : 'This account is not the one linked to the record of this request.',
              data: { namespace: pending.externalId.namespace, reason: outcome.reason }
            }
          });
        }
        if (!outcome.ok && outcome.kind === 'unavailable') {
          logger.error('external-id check unavailable on access request ' + keyRef(req.params.key) +
            ' (' + outcome.reason + '): ' + (outcome.detail ?? ''));
          return res.status(503).json({
            error: {
              id: 'external-id-check-unavailable',
              message: 'The external id of this request could not be checked by this server. ' +
                'The access request is unchanged; retry shortly.',
              data: { reason: outcome.reason }
            }
          });
        }
      }

      // Decide how the credential is delivered, after the consent check (so a
      // bad grant is refused before any secret exists).
      if (status === 'ACCEPTED' && hasHandoffField) {
        // Shape H: the auth UI created the secret itself and posts only the
        // key. Store it verbatim; the token never reaches this core.
        const parsed = parseHandoffField(req.body.handoff, sharedSecrets.key.parse);
        if (typeof parsed === 'string') {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: parsed } });
        }
        const apiErr = tokenlessEndpointError(req.body.apiEndpoint);
        if (apiErr != null) {
          return res.status(400).json({ error: { id: 'invalid-parameters', message: apiErr } });
        }
        update = { status: 'ACCEPTED', username: req.body.username, apiEndpoint: req.body.apiEndpoint, handoff: parsed, cmcInviteOutcomes, externalIdDeclined };
      } else if (status === 'ACCEPTED' && wantsHandoff && !isDelegatedGrant) {
        // Shape L on a request that asked for a hand-off, not delegated:
        // server conversion. Move the inline token into a one-time secret on
        // the user's core and keep only the key. The token exists on this
        // core for the life of this handler only, never stored.
        // Clamp to the request's remaining life AND to sharedSecrets:maxTtl:
        // that cap is a hard REFUSAL in the create, not a silent clamp, so a
        // handoffTtl above it would make every conversion fail (permanent
        // inline fallback) instead of just shortening the secret.
        const maxTtlCfg = app.config.get('sharedSecrets:maxTtl');
        const maxTtlS = typeof maxTtlCfg === 'number' && maxTtlCfg > 0 ? maxTtlCfg : 2592000;
        const remainingS = Math.floor((pending.expiresAt - Date.now()) / 1000);
        const ttlSeconds = Math.max(1, Math.min(handoffTtlSeconds(), remainingS, maxTtlS));
        const result = await createHandoff({
          app,
          username: req.body.username,
          token: req.body.token,
          apiEndpoint: req.body.apiEndpoint,
          requestingAppId: pending.requestingAppId,
          ttlSeconds
        });
        if ('handoff' in result) {
          update = { status: 'ACCEPTED', username: req.body.username, apiEndpoint: result.apiEndpoint, handoff: result.handoff, cmcInviteOutcomes, externalIdDeclined };
        } else {
          // Fall back to inline delivery: never worse than today. Log the
          // reason class and a reference to the request, never the token nor
          // the key (which fetches it).
          logger.warn('credential hand-off fell back to inline for access request ' +
            keyRef(req.params.key) + ' (' + result.fallback + ')');
        }
      }

      let state: AccessState | null;
      try {
        // Same size ceiling as at creation, plus the fixed headroom a
        // decision may add (so a request created at the ceiling can still be
        // accepted): this post rewrites the same entry, and whoever holds the
        // key needs no credentials to send it.
        // Written only if the request is still bound to the decide challenge
        // checked above: an auth page claiming it meanwhile wins.
        state = await accessState.update(req.params.key, update, { maxBytes: maxRequestBytes(), expectDecideChallenge: pending.decideChallenge ?? null });
      } catch (err) {
        const refusal = refusalOf(err);
        if (refusal != null) return respondRefusal(res, refusal, err as Error);
        if (isClaimedRefusal(err)) {
          logger.info('decide verifier missing on access request ' + keyRef(req.params.key) + ': claimed while deciding');
          return respondInvalidDecideVerifier(res);
        }
        // Decided by a concurrent post since it was read above.
        const decided = decidedStateOf(err);
        if (decided != null) return answerDecided(res, decided, status);
        throw err;
      }
      if (!state) {
        return res.status(400).json({
          error: { id: 'unknown-access-key', message: 'Unknown or expired access key' }
        });
      }
      if (endpointMismatch != null) {
        logger.warn('apiEndpoint posted on access request ' + keyRef(req.params.key) + ' is not the platform endpoint of the account (' +
          endpointMismatch + ' differs); stored as posted (access:checkApiEndpoint is log)');
      }
      respondWithState(res, state);
    } catch (err) { next(err); }
  });

  /**
   * The answer to a decision post: the decided state, as the poll serves it.
   * On a request created with a poll challenge, the outcome only: the
   * credential goes to a poll that shows the verifier, never to whoever holds
   * the key (the poster sent it, and a replay must not hand it back).
   */
  function respondWithState (res: Response, state: AccessState) {
    let response: Record<string, unknown>;
    if (state.status === 'ACCEPTED' && state.pollChallenge == null) {
      response = acceptedBody(state);
    } else {
      response = { status: state.status };
      if (state.status === 'REFUSED' || state.status === 'ERROR') {
        response.reasonId = state.reasonId;
        response.message = state.message;
      }
    }
    res.status(state.code).json(response);
  }

  /**
   * The decide-proof gate of a decision post, or null when it may proceed.
   * Claimed request: the verifier must prove its challenge (401 otherwise;
   * the value is never logged). Unclaimed request: as before, unless
   * `access:requireDecideProof` (400, whatever header was sent).
   */
  function decideProofRefusal (req: PryvRequest, pending: AccessState): ((res: Response) => unknown) | null {
    if (pending.decideChallenge != null) {
      if (accessState.verifiesDecideChallenge(pending, req.headers[DECIDE_VERIFIER_HEADER])) return null;
      logger.info('decide verifier mismatch on access request ' + keyRef(req.params.key));
      return respondInvalidDecideVerifier;
    }
    if (!requireDecideProof()) return null;
    return (res) => res.status(400).json({
      error: {
        id: 'decide-proof-required',
        message: 'This core requires the auth page to claim an access request before deciding it (access:requireDecideProof); use an auth page that sends ' + DECIDE_CHALLENGE_PARAM + '.',
        data: { param: DECIDE_CHALLENGE_PARAM }
      }
    });
  }

  /**
   * A post on a request that already holds a decision. The first decision
   * wins and is never rewritten. The same decision again (a page posting
   * twice, a retry after a lost answer) gets the stored outcome, exactly as
   * the first post did, and nothing is written; a different decision is
   * refused with 409.
   */
  function answerDecided (res: Response, stored: AccessState, status: string) {
    if (stored.status === status) return respondWithState(res, stored);
    return res.status(409).json({
      error: {
        id: ErrorIds.InvalidOperation,
        message: 'This access request was already decided (' + stored.status + ').',
        data: { status: stored.status }
      }
    });
  }

  /**
   * POST /access/invitationtoken/check: check the validity of an invitation token.
   * Returns plain text 'true' or 'false'. Within a per-address budget (see
   * `invitationCheckBudget.ts`): past it, 429 with Retry-After.
   * Served at the root of a core and under `/reg` (the register host
   * `reg.<domain>` maps its requests to `/reg/*`, see expressApp.ts).
   */
  expressApp.post(['/access/invitationtoken/check', '/reg/access/invitationtoken/check'], async (req: PryvRequest, res: Response, next: NextFunction) => {
    try {
      const retryAfterSeconds = await reserveInvitationCheck(clientIp(req));
      if (retryAfterSeconds != null) {
        return next(errors.tooManyAttempts(retryAfterSeconds, {
          message: `Too many invitation token checks from this address; retry in ${retryAfterSeconds} s.`,
          data: { retryAfterSeconds }
        }));
      }
      const token = req.body.invitationtoken;
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const isValid = await platform.isInvitationTokenValid(token);
      res.type('text/plain').send(isValid ? 'true' : 'false');
    } catch (err) { next(err); }
  });
}
