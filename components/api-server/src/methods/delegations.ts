/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { MethodNext } from './_types.ts';
import type { DeletionNoticeRow } from 'storages/interfaces/baseStorage/DeletionNoticesLocalDB.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';
import { logThrown as logThrownCall } from './helpers/errorSummary.ts';
const require = createRequire(import.meta.url);

/**
 * Account-delegation method family (`delegations.*`).
 *
 * Wires the plugin's pure handshake orchestration (components/delegation) to
 * the api-server: mall access, identity resolution through the platform layer,
 * and cross-core delivery (core-to-core system endpoint for the invite and the
 * account creation; bearer marker-access method calls for everything after the
 * invite: see the delivery note in components/delegation/src/attach.ts).
 *
 * Client-facing methods require a personal token. A delegated session (a
 * delegate PAT) counts as personal for them, except for detach and
 * invite-cancel (genuine login only) and for the acts by which the account
 * would act as a delegate of another account (CHAIN_REFUSED_METHODS below):
 * control does not pass along. Controlled-side methods (accept/refuse
 * response) authorize purely on the forge-protected `clientData.delegation`
 * marker of the calling access.
 */

const APIError = require('errors').APIError;
const errors = require('errors').factory;
const commonFns = require('./helpers/commonFunctions.ts');
const { getLogger, ready } = require('@pryv/boiler');
const { getUsersRepository } = require('business/src/users/index.ts');
const { getPlatform } = require('platform');
const { peerUrlProblem, insecurePeerUrlAllowed, peerFetchOptions } = require('platform/src/coreIdentity.ts');
const { peerCallAuthorization, peerRefusalHint } = require('business/src/auth/peerSignature.ts');
const { getStorageLayer } = require('storage');
const { peerFetch } = require('business/src/outbound/peerFetch.ts');
const { fromCallback } = require('utils');
const { buildMallForCmc, buildBackgroundMallForCmc } = require('./helpers/cmcMall.ts');
const { buildMemberSweep } = require('./helpers/cmcMemberSweep.ts');
const { localFirstFetch } = require('./helpers/localDelivery.ts');
const { getDeletionNoticesLocal } = require('business/src/auth/deletionNotices.ts');
const { selfIdentityHost } = require('./helpers/selfIdentityHost.ts');
const { buildSystemCreateAccountDeps, buildUndoCreationDeps, assertDelegatedUsernameAllowed, assertCreateAccountParams } = require('./helpers/delegationAccounts.ts');
const { accessBaseId } = require('business/src/accesses/refs.ts');
const { buildSystemInviteDeps, delegationLimits, describeDelegationLimits } = require('./helpers/delegationInvites.ts');
const { registrationClosedBySetup, REGISTRATION_CLOSED_BY_SETUP } = require('business/src/admin/registrationGate.ts');
const { setDeletionTeardownStep, trackTeardownDelivery, setDeletionGuard } = require('business/src/auth/deletionTeardown.ts');
const { suspensionOf } = require('business/src/autoDeletion/suspensionGate.ts') as typeof import('business/src/autoDeletion/suspensionGate.ts');
const { setTransferDelegation, TRANSFER_INVITE_PURPOSE } = require('./helpers/transferDelegation.ts');
const { createDelegationVerifier, isNoRecordsError } = require('./helpers/delegationVerify.ts');
// An account-transfer invite is accepted only while its transfer is claimed.
const acceptCheck = async (input: { bUserId: string; relId: string; delegateUsername: string; purpose?: string; activated?: boolean }): Promise<string | null> =>
  await require('./helpers/autoDeletion.ts').transferInviteRefusal(input);
const cmc = require('cmc');
const delegation = require('delegation');
const { readRoleRow, hasActiveGrant } = require('business/src/admin/roles.ts');
const { adminAccountDelegationRefused } = require('./helpers/adminDelegation.ts');
// Production id generator (the legacy `cuid` package is dev-only and is pruned
// from production builds; `@paralleldrive/cuid2` is the shipped dependency).
const { createId: createCuid } = require('@paralleldrive/cuid2');
type MethodContext = BaseMethodContext & {
  access?: { id?: string; isPersonal?: () => boolean; clientData?: { delegation?: { kind?: string; relId?: string; delegate?: { username?: string; hostSlug?: string } } } | null } | null;
};

/** The account a creation made, as the delegate's core knows it (see the plugin's `undoCreatedAccount`). */
type CreatedAccount = { username: string; relId: string; controlApiEndpoint?: string; invitationToken?: string };

/** Attempts of the undo call to another core, and the pause before each retry (ms). */
const UNDO_PEER_ATTEMPTS = 3;
const UNDO_PEER_PAUSES_MS: readonly number[] = [1000, 3000];
const UNDO_PEER_TIMEOUT_MS = 10_000;
/** Answers to a retried undo call that tell the first one may have done it (the control access is gone with the account). */
const UNDO_GONE_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);

const DEFAULT_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DAY_MS = 24 * 60 * 60 * 1000;
/** createAccount refusals that keep their count against the daily limit. */
const COUNTED_REFUSALS: ReadonlySet<string> = new Set(['invitationToken-invalid', 'item-already-exists']);

/**
 * The client-facing acts by which an account acts AS A DELEGATE of another
 * account: obtain a delegate token for it, accept its invite, create an
 * account it controls. A delegated session (a personal token carrying a
 * delegation marker) is refused them (`delegation-chain-not-allowed`): a
 * delegate of this account would otherwise reach, through it, accounts whose
 * owners never chose that delegate and whose records do not name it. Inviting
 * another delegate for this account (`requestAttach`) stays open: the new
 * delegate is recorded on this account by name.
 */
const CHAIN_REFUSED_METHODS: ReadonlySet<string> = new Set([
  'delegations.getToken',
  'delegations.acceptAttach',
  'delegations.createAccount',
]);

/**
 * The client-facing methods a delegated session may call: they act on this
 * account only. Every method gated by `clientGate` is in exactly one of the
 * two sets, else the registration throws: a new method is classified on
 * purpose, never ungated by default.
 */
const DELEGATED_SESSION_OPEN_METHODS: ReadonlySet<string> = new Set([
  'delegations.requestAttach',
  'delegations.refuseAttach',
  'delegations.listDelegates',
  'delegations.listControlled',
  'delegations.dismissControlled',
]);

function nowSeconds (): number { return Math.floor(Date.now() / 1000); }
function newRelId (): string { return createCuid(); }

/** Duck-typed guard for the plugin's DelegationError (crosses an untyped CJS boundary). */
function isDelegationErr (e: unknown): e is { id: string; message: string; httpStatus: number; data?: unknown } {
  return e != null && typeof (e as { id?: unknown }).id === 'string' && typeof (e as { httpStatus?: unknown }).httpStatus === 'number';
}

/** Convert a plugin DelegationError into an api-server APIError. */
function toApiError (err: unknown): Error {
  if (isDelegationErr(err)) {
    const apiError = new APIError(err.id, err.message, { httpStatus: err.httpStatus, data: err.data });
    const retryAfter = (err.data as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (typeof retryAfter === 'number') apiError.httpHeaders = { 'Retry-After': String(retryAfter) };
    return apiError;
  }
  if (err instanceof Error) return errors.unexpectedError(err);
  return errors.unexpectedError(new Error(String(err)));
}

export default async function produceDelegationsApiMethods (api: { register (...args: unknown[]): unknown }): Promise<void> {
  const config = await ready();
  const logger = getLogger('methods:delegations');

  // The credentials the delegation records keep (the peer endpoints of the
  // teardown notice and of the control access, the invite capability) are
  // sealed under the core's token protection; set once per process, also when
  // the methods are off (the records of a core that ran them stay readable).
  {
    const tokenProtection = require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(config);
    delegation.configureRecordSeal({
      seal: (context: string, value: string) => tokenProtection.sealSecret(context, value),
      open: (context: string, stored: string) => tokenProtection.openSecret(context, stored),
    });
  }

  const delegationActive = config.get('delegation:active') !== false;
  if (!delegationActive) {
    logger.info('delegation:active is false — delegations.* methods are not registered');
    return;
  }

  // A malformed limit refuses the start rather than silently becoming its default.
  const limitProblems = describeDelegationLimits(config).problems;
  if (limitProblems.length > 0) throw new Error('Invalid delegation configuration: ' + limitProblems.join('; '));

  const mall = await buildMallForCmc();
  const usersRepository = await getUsersRepository();
  const platform = await getPlatform();
  const storageLayer = await getStorageLayer();
  const sessionsStorage = storageLayer.sessions;
  const slugifyHost: (h: string) => string = cmc.slug.slugifyHost;
  const postToPeer = cmc.postToPeer;
  const thisCoreId = config.get('core:id');

  // Audit singleton (only when auditing is on). Used to record a
  // controlled-side token issuance on the SAME-CORE dispatch path, which does
  // not pass through the audited method wrapper (the cross-core path does, so
  // its issuance is audited automatically). Kept behind the flag so the direct
  // dispatch stays audit-parity with cross-core.
  const isAuditActive = config.get('audit:active') === true;
  const audit = isAuditActive ? require('audit').default : null;
  const noopTracing = {
    startSpan (_n: string): void {},
    finishSpan (_n: string): void {},
    logForSpan (_n: string, _ctx: Record<string, unknown>): void {},
  };

  /**
   * Record a `delegations.issueToken` audit event on the controlled account (B)
   * for a SAME-CORE issuance. Mirrors the record the cross-core method wrapper
   * writes: same methodId, attributed to B's control access (so the delegate
   * identity is stamped from its marker). Best-effort — a failed audit-write
   * must not fail the token issuance the caller already completed.
   */
  async function recordSameCoreIssueTokenAudit (bUserId: string, relId: string): Promise<void> {
    if (audit == null) return;
    try {
      const controlAccess = await delegation.store.findMarkerAccess(mall, bUserId, relId, 'control');
      if (controlAccess == null) return;
      const context = {
        methodId: 'delegations.issueToken',
        user: { id: bUserId },
        access: { id: controlAccess.id, clientData: controlAccess.clientData },
        tracing: noopTracing,
        source: { name: 'delegation-same-core' },
        originalQuery: {},
      };
      await audit.validApiCall(context, {});
    } catch (err) {
      logger.error('same-core issueToken audit-write failed (continuing)', err);
    }
  }

  /**
   * Reuse-or-generate a session for {username, appId} and return its id — the
   * exact login-flow behaviour (sessionsStorage.getMatching else generate). The
   * returned id becomes the delegate PAT token, so a re-issue for the same
   * delegate returns the SAME token while the session is alive.
   */
  async function mintSession (username: string, appId: string, userId: string): Promise<string> {
    // Same session shape as a login: matched by user id too, so a session of a
    // former owner of this username is never reused.
    if (typeof userId !== 'string' || userId === '') throw new Error('AF: mintSession needs the account id');
    const sessionData = { username, appId, userId };
    const existing = await fromCallback((cb: (e: unknown, id: string | null) => void) => sessionsStorage.getMatching(sessionData, cb)) as string | null;
    if (existing != null) return existing;
    return await fromCallback((cb: (e: unknown, id: string) => void) => sessionsStorage.generate(sessionData, null, cb)) as string;
  }

  /** Whether a session is alive (exists and not expired). */
  async function sessionAlive (sessionId: string): Promise<boolean> {
    const data = await fromCallback((cb: (e: unknown, d: unknown) => void) => sessionsStorage.get(sessionId, cb));
    return data != null;
  }

  // ---- identity -----------------------------------------------------------

  async function selfHost (): Promise<string> {
    return selfIdentityHost(config);
  }

  async function selfIdentity (username: string): Promise<{ username: string; host: string; hostSlug: string }> {
    const host = await selfHost();
    return { username, host, hostSlug: slugifyHost(host) };
  }

  async function localUserId (username: string): Promise<string | null> {
    try {
      const id = await usersRepository.getUserIdForUsername(username);
      return id ?? null;
    } catch (_e) { return null; }
  }

  /**
   * Resolve a username to its owning account on this platform. Single-core
   * collapses to a local lookup. Cross-core derivation is best-effort from the
   * platform core registry.
   */
  async function resolveTarget (username: string): Promise<{ found: boolean; isSelf: boolean; userId?: string; hostSlug: string; host: string; coreBaseUrl?: string }> {
    const self = await selfHost();
    if (platform.isSingleCore) {
      const id = await localUserId(username);
      return { found: id != null, isSelf: true, userId: id ?? undefined, hostSlug: slugifyHost(self), host: self };
    }
    const coreId = await platform.getUserCore(username);
    if (coreId == null) {
      return { found: false, isSelf: false, hostSlug: slugifyHost(self), host: self };
    }
    if (thisCoreId != null && coreId === thisCoreId) {
      const id = await localUserId(username);
      return { found: id != null, isSelf: true, userId: id ?? undefined, hostSlug: slugifyHost(self), host: self };
    }
    // Cross-core: resolve the peer core's public URL through the platform
    // helper, which knows the explicit `core.url` a peer advertises through its
    // registry row and otherwise derives the URL from `core.id + dns.domain`.
    // Reading the registry row here instead would only ever see an explicit
    // `core.url`, which neither the config wizard nor the bootstrap bundle
    // writes — that made every cross-core call fail on a normal dns-active
    // deployment. `resolveTargetCore()` below already went through the helper.
    const coreBaseUrl = platform.coreIdToUrl(coreId);
    const host = safeHost(coreBaseUrl);
    // The helper falls back to THIS core's own URL when it can resolve neither
    // (no cached peer url, no domain). Delivering a cross-core invite to
    // ourselves would be worse than refusing it, so "resolved to self" counts
    // as unresolved: we already know coreId is not this core.
    const selfBaseUrl = thisCoreId != null ? platform.coreIdToUrl(thisCoreId) : null;
    if (host == null || (selfBaseUrl != null && coreBaseUrl === selfBaseUrl)) {
      throw delegation.attach.delegationError(
        delegation.errorIds.DelegationErrorIds.UNKNOWN_CORE,
        'Could not resolve the delegate account core endpoint', 400);
    }
    return { found: true, isSelf: false, hostSlug: slugifyHost(host), host, coreBaseUrl };
  }

  function safeHost (url: string): string | null {
    try { return new URL(url).host; } catch (_e) { return null; }
  }

  // Whether the account behind a delegate's name still holds the
  // relationship (helpers/delegationVerify.ts): checked at every token
  // issuance (a lookup failure throws, never "gone"), and by the lists after
  // their answer, on the mall for background work.
  const verifierDeps = { platform, usersRepository, thisCoreId: thisCoreId ?? null, fetch: peerFetch, destroySession, logger: getLogger('delegations:verify'), now: nowSeconds };
  const verifier = createDelegationVerifier({ ...verifierDeps, mall });
  const listVerifier = createDelegationVerifier({ ...verifierDeps, mall: await buildBackgroundMallForCmc() });
  const verifyDelegate = (content: Record<string, unknown>) => verifier.verifyDelegate(content);

  /** After a list's answer: the relationships of the account not checked lately (not awaited). */
  function recheckAfterList (kind: 'delegates' | 'controlled', userId: string): void {
    listVerifier.recheckRelationships(kind, userId).catch((err: unknown) => {
      logger.warn('delegation: relationship checks after a list failed', { kind, error: err instanceof Error ? err.name : 'unknown' });
    });
  }

  // ---- cross-core delivery ------------------------------------------------

  /**
   * A peer or same-core call whose throw the plugin answers without its
   * detail (the call may carry an endpoint with its token, a password): the
   * step and the error's name and codes are logged here, never its message,
   * then it is rethrown.
   */
  function logThrown<A extends unknown[], R> (what: string, call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return logThrownCall(logger, 'delegation ' + what, isDelegationErr, call);
  }

  function makeDeliverInvite () {
    return logThrown('invite delivery', async function deliverInvite (target: { isSelf: boolean; coreBaseUrl?: string }, payload: Record<string, unknown>) {
      if (target.isSelf) {
        try {
          const res = await delegation.handleSystemInvite(await buildSystemInviteDeps(), payload);
          return { ok: true, status: 200, body: res };
        } catch (err) {
          if (isDelegationErr(err)) return { ok: false, status: err.httpStatus, body: { id: err.id } };
          throw err;
        }
      }
      // cross-core: system endpoint gated by the core-to-core credential.
      return await postToCore(target.coreBaseUrl, '/system/delegation/invite', payload);
    });
  }

  /**
   * POST to another core's core-to-core system endpoint, with the
   * core-to-core credential (a signed call, or the admin key: see
   * business/src/auth/peerSignature.ts). The target URL is checked first; the
   * call is time-bounded and never follows a redirect.
   */
  async function postToCore (coreBaseUrl: string | undefined, path: string, payload: Record<string, unknown>) {
    const problem = peerUrlProblem(coreBaseUrl, { allowInsecure: insecurePeerUrlAllowed(config) });
    if (problem != null) {
      logger.warn('refusing a core-to-core call: ' + problem);
      throw delegation.attach.delegationError(
        delegation.errorIds.DelegationErrorIds.UNKNOWN_CORE,
        'Could not resolve the target core endpoint', 400);
    }
    const base = String(coreBaseUrl).replace(/\/$/, '');
    const body = JSON.stringify(payload);
    const credential = peerCallAuthorization(config, { url: base, method: 'POST', path, body, from: thisCoreId });
    if ('failure' in credential) {
      logger.warn('refusing a core-to-core call: ' + credential.failure);
      throw errors.unexpectedError(new Error('core-to-core call to ' + path + ' not sent: ' + credential.failure));
    }
    const res = await fetch(base + path, peerFetchOptions({
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: credential.authorization },
      body,
    }));
    let answer: unknown = null;
    try { answer = await res.json(); } catch (_e) { answer = null; }
    if (!res.ok) {
      const hint = peerRefusalHint(config, res.status);
      if (hint !== '') logger.warn('core-to-core call to ' + base + path + ' answered ' + res.status + hint);
    }
    return { ok: res.ok, status: res.status, body: answer };
  }

  /**
   * Validate + resolve the target core for a create-from-delegate request. An
   * absent/empty `core` param defaults to A's own core. A provided `core` is
   * validated against the platform core registry (its id or URL); an unknown
   * value → delegation-unknown-core (400). Single-core accepts only its own core
   * id/url.
   */
  async function resolveTargetCore (core: string | undefined): Promise<{ isSelf: boolean; hostSlug: string; host: string; coreBaseUrl?: string }> {
    const self = await selfHost();
    const selfRes = { isSelf: true, hostSlug: slugifyHost(self), host: self };
    const wanted = String(core ?? '').trim();
    if (wanted.length === 0) return selfRes;

    if (platform.isSingleCore) {
      if (wanted === thisCoreId || wanted === platform.coreId || wanted === platform.coreIdToUrl(platform.coreId)) {
        return selfRes;
      }
      throw delegation.attach.delegationError(
        delegation.errorIds.DelegationErrorIds.UNKNOWN_CORE,
        'Unknown target core "' + wanted + '"', 400);
    }

    const cores = (await platform.getAllCoreInfos()) as Array<{ id: string }>;
    const match = cores.find((c) => c.id === wanted || platform.coreIdToUrl(c.id) === wanted);
    if (match == null) {
      throw delegation.attach.delegationError(
        delegation.errorIds.DelegationErrorIds.UNKNOWN_CORE,
        'Unknown target core "' + wanted + '"', 400);
    }
    if (thisCoreId != null && match.id === thisCoreId) return selfRes;
    const coreBaseUrl = platform.coreIdToUrl(match.id);
    const host = safeHost(coreBaseUrl) ?? self;
    return { isSelf: false, hostSlug: slugifyHost(host), host, coreBaseUrl };
  }

  /**
   * Build the create-account deliverer. Same-core dispatches directly to the
   * plugin's target-core handler (no HTTP), reusing this core's provision/rollback
   * deps; cross-core posts to the core-to-core system endpoint.
   */
  function makeCallCreateAccount () {
    return logThrown('account creation call', async function callCreateAccount (target: { isSelf: boolean; coreBaseUrl?: string }, payload: Record<string, unknown>) {
      if (target.isSelf) {
        try {
          const sysDeps = await buildSystemCreateAccountDeps();
          const res = await delegation.handleSystemCreateAccount(sysDeps, payload);
          return { ok: true, status: 200, body: res };
        } catch (err) {
          // The data names a conflicting field (never a credential).
          if (isDelegationErr(err)) return { ok: false, status: err.httpStatus, body: { id: err.id, ...(err.data != null ? { data: err.data } : {}) } };
          throw err;
        }
      }
      return await postToCore(target.coreBaseUrl, '/system/delegation/create-account', payload);
    });
  }

  /**
   * Remove an account a creation by `delegate` made that the delegate could
   * not record (its mirror write failed): the account would otherwise stand
   * with no way in for its delegate. The account's core erases it, as a
   * failed creation is rolled back (the invitation token given back), only
   * while it is exactly what the creation left (`delegation.handleUndoCreation`,
   * the same checks on both paths): on this core directly, on another core
   * through the control access the creation answered (`controlled-side/undo-creation`).
   * What the creation already did that cannot be undone stays done: a proof
   * of the email consumed, a verification mail sent. Answers whether the
   * account is gone; when it is not, it stays with its relationship and a
   * warning names it.
   */
  async function undoCreatedAccount (target: { isSelf: boolean; host?: string }, created: CreatedAccount, delegate: { username: string; userId: string }): Promise<boolean> {
    if (!target.isSelf) return await undoCreatedAccountOnPeer(target, created);
    try {
      const userId = await usersRepository.getUserIdForUsername(created.username);
      if (userId == null) return false;
      const anchor = await delegation.store.findAnchorByRelId(mall, userId, created.relId);
      const controlAccessId = (anchor?.content as { controlAccessId?: unknown } | undefined)?.controlAccessId;
      if (typeof controlAccessId !== 'string') return false;
      await delegation.handleUndoCreation(await buildUndoCreationDeps(), {
        bUserId: userId,
        bUsername: created.username,
        relId: created.relId,
        delegate: { username: delegate.username, hostSlug: (await selfIdentity(delegate.username)).hostSlug, userId: delegate.userId },
        controlAccessId,
        ...(typeof created.invitationToken === 'string' ? { invitationToken: created.invitationToken } : {}),
      });
      return true;
    } catch (err) {
      logger.warn('createAccount: a new account its delegate could not record was not removed', {
        relId: created.relId, controlled: created.username, ...(isDelegationErr(err) ? { refusal: err.id } : { error: err instanceof Error ? err.name : 'unknown' }),
      });
      return false;
    }
  }

  /**
   * The undo on another core: the control access of the created account,
   * which this core holds in memory only (the mirror that would keep it was
   * not written), calls `controlled-side/undo-creation`. Retried on a
   * transport failure or a 5xx (a 4xx is final). An answer may be lost after
   * the account was erased (a retry is then refused, the control access
   * being gone with it): the account's name free on the platform says it is
   * gone. Logs neither the endpoint, nor a token, nor the peer's message.
   */
  async function undoCreatedAccountOnPeer (target: { host?: string }, created: CreatedAccount): Promise<boolean> {
    // "Not confirmed removed": an erasure that failed once started on the
    // other core is completed there later (its record stays).
    const warn = (status: number | null, reason?: string) => logger.warn('createAccount: the new account on another core was not recorded by its delegate and was not confirmed removed', {
      relId: created.relId, controlled: created.username, host: target.host ?? null, status, ...(reason != null ? { reason } : {}),
    });
    if (typeof created.controlApiEndpoint !== 'string' || created.controlApiEndpoint === '') {
      warn(null, 'endpoint');
      return false;
    }
    let reason: string | undefined;
    const body: Record<string, unknown> = { relId: created.relId };
    if (typeof created.invitationToken === 'string') body.invitationToken = created.invitationToken;
    let lastStatus: number | null = null;
    for (let attempt = 0; attempt < UNDO_PEER_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, UNDO_PEER_PAUSES_MS[attempt - 1] ?? 0));
      let r: { ok: boolean; status: number; body?: unknown; reason?: string };
      try {
        r = await postToPeer({
          apiEndpoint: created.controlApiEndpoint,
          path: 'delegations/controlled-side/undo-creation',
          body,
          deps: { fetch: peerFetch, timeoutMs: UNDO_PEER_TIMEOUT_MS, logger: getLogger('delegations:outbound') },
        });
      } catch (err) {
        // An endpoint that does not parse: nothing to retry.
        logger.debug('createAccount: the undo call on another core could not be sent', { relId: created.relId, error: err instanceof Error ? err.name : 'unknown' });
        reason = 'endpoint';
        break;
      }
      lastStatus = r.status;
      if (r.ok) {
        if ((r.body as { undone?: unknown } | null)?.undone === true) return true;
        break;
      }
      if (attempt > 0 && UNDO_GONE_STATUSES.has(r.status)) break;
      if (!cmc.isRetryableFailure(r)) break;
    }
    // Whatever the answers said, an account whose name is free on the
    // platform is gone (a lookup that fails is not that answer).
    try {
      if ((await platform.getUserCore(created.username)) == null) return true;
    } catch (err) {
      // Not known: not gone.
      logger.debug('createAccount: the name of the account on another core could not be read', { relId: created.relId, error: err instanceof Error ? err.name : 'unknown' });
    }
    warn(lastStatus, reason);
    return false;
  }

  /**
   * A same-core dispatch reaches the controlled account's handler without
   * the method chain, so without the lock of a suspended account
   * (`account.autoDeletion.suspension`): the calls that lock refuses on
   * another core (a token issue, an accept answering a control endpoint) are
   * refused here the same way (403 `account-suspended`).
   */
  async function suspendedAccountRefusal (bUserId: string): Promise<{ ok: false; status: number; body: { id: string } } | null> {
    if (await suspensionOf(bUserId) == null) return null;
    return { ok: false, status: 403, body: { id: 'account-suspended' } };
  }

  /**
   * Build the controlled-side caller for a given controlled account. Same-core
   * dispatches directly to the plugin handler (no HTTP); cross-core posts to
   * the controlled account's core via the capability bearer endpoint.
   */
  function makeCallControlledSide (controlledUsername: string) {
    return logThrown('controlled-side call', async function callControlledSide (endpoint: string, action: 'accept-response' | 'refuse-response' | 'accept-complete', body: Record<string, unknown>) {
      const target = await resolveTarget(controlledUsername);
      if (target.isSelf && target.userId != null) {
        if (action === 'accept-response') {
          const refused = await suspendedAccountRefusal(target.userId);
          if (refused != null) return refused;
        }
        const deps = { mall, now: nowSeconds, acceptCheck, logger };
        try {
          if (action === 'accept-response') {
            const res = await delegation.handleAcceptResponse(deps, { bUserId: target.userId, ...(body as object) } as never);
            return { ok: true, status: 200, body: res };
          }
          if (action === 'accept-complete') {
            const res = await delegation.handleAcceptComplete(deps, { bUserId: target.userId, ...(body as object) } as never);
            return { ok: true, status: 200, body: res };
          }
          const res = await delegation.handleRefuseResponse(deps, { bUserId: target.userId, ...(body as object) } as never);
          return { ok: true, status: 200, body: res };
        } catch (err) {
          if (isDelegationErr(err)) return { ok: false, status: err.httpStatus, body: { id: err.id } };
          throw err;
        }
      }
      const r = await postToPeer({
        apiEndpoint: endpoint,
        path: 'delegations/controlled-side/' + action,
        body,
        deps: { fetch: peerFetch, logger: getLogger('delegations:outbound') },
      });
      if (r.ok) return { ok: true, status: r.status, body: r.body };
      return { ok: false, status: r.status, body: (r as { body?: unknown }).body ?? null };
    });
  }

  /**
   * Build the detach-notify caller for a controlled account's B→A mirror-sync.
   * Same-core dispatches directly to the A-side handler; cross-core posts to A's
   * notify endpoint (bearer = the notify marker access). Best-effort: the caller
   * swallows failure and A reconciles the mirror lazily.
   */
  function makeNotifyDetach (delegateUsername: string) {
    return async function notifyDetach (notifyApiEndpoint: string, relId: string) {
      const target = await resolveTarget(delegateUsername);
      if (target.isSelf && target.userId != null) {
        try {
          const res = await delegation.handleDetachNotify({ mall, now: nowSeconds }, { aUserId: target.userId, relId });
          return { ok: true, status: 200, body: res };
        } catch (err) {
          if (isDelegationErr(err)) return { ok: false, status: err.httpStatus, body: { id: err.id } };
          throw err;
        }
      }
      const r = await postToPeer({
        apiEndpoint: notifyApiEndpoint,
        path: 'delegations/controlled-side/detach-notify',
        body: {},
        deps: { fetch: peerFetch, logger: getLogger('delegations:outbound') },
      });
      if (r.ok) return { ok: true, status: r.status, body: r.body };
      return { ok: false, status: r.status, body: (r as { body?: unknown }).body ?? null };
    };
  }

  // Detach deletes the consent grants a delegate gave through the
  // relationship (it is the authoritative revocation, done before this runs);
  // their requesters are then told through the same notification a consent
  // withdrawal by `accesses.delete` sends: `consent/revoke-cmc` delivered to
  // the requester's inbox, the invite it descends from marked revoked. Fire
  // and forget, like on that route: a slow or unreachable requester never
  // holds the detach.
  const cmcConsentGrantsRevokedNotice = cmc.createAccessesDeletePostHook({
    // Runs after the response: nothing is written for an account erased
    // meanwhile.
    mall: await buildBackgroundMallForCmc(),
    // A requester account on this core is reached in-process, as by the
    // accesses.delete hook; any other through the guarded peerFetch.
    fetch: localFirstFetch(api, storageLayer, peerFetch),
    timeoutMs: 15_000,
    logger: getLogger('cmc:delegation-detach'),
    // A membership of a group account the detached administrator approved is
    // offboarded with the delegation.
    memberSweep: await buildMemberSweep(api),
    sweepReason: 'detach',
    // A requester that cannot be reached gets the notice queued for the
    // retry loop, when it runs; in the core's deletion outbox when the
    // account's own queue refuses it (account erased meanwhile).
    enqueueRetries: config.get('cmc:retryLoop:enabled') === true,
    deletionOutbox: { insert: async (row: DeletionNoticeRow) => (await getDeletionNoticesLocal()).insert(row) },
  });
  function notifyConsentGrantsRevoked (bUserId: string, grants: unknown[]): void {
    Promise.resolve()
      .then(() => cmcConsentGrantsRevokedNotice(bUserId, grants))
      .catch((err: unknown) => {
        logger.warn('detach: consent-grant revocation notice failed', { error: String((err as Error)?.message ?? err) });
      });
  }

  /** Destroy a session by its id (the delegate PAT token IS the session id). */
  async function destroySession (token: string): Promise<void> {
    await fromCallback((cb: (e: unknown) => void) => sessionsStorage.destroy(token, cb));
  }

  /**
   * Build the control-side caller for a controlled account — the token-mint
   * channel. Same-core dispatches directly to the PAT-mint handler (no HTTP,
   * relId taken from A's mirror + A's own identity); cross-core posts to the
   * controlled account's core via the control bearer endpoint.
   */
  function makeCallControl (controlledUsername: string, aUsername: string, aUserId: string) {
    return logThrown('token issuance (control call)', async function callControl (controlApiEndpoint: string, relId: string) {
      const target = await resolveTarget(controlledUsername);
      if (target.isSelf && target.userId != null) {
        const refused = await suspendedAccountRefusal(target.userId);
        if (refused != null) return refused;
        try {
          const res = await delegation.handleIssueToken(
            { mall, now: nowSeconds, mintSession, sessionAlive, destroySession, verifyDelegate, logger },
            {
              bUserId: target.userId,
              bUsername: controlledUsername,
              relId,
              expectDelegateUsername: aUsername,
              expectDelegateUserId: aUserId,
            });
          // Same-core issuance skips the audited method wrapper the cross-core
          // path goes through; record the issuance on B so both paths leave one
          // issuance audit record attributed to the delegate.
          await recordSameCoreIssueTokenAudit(target.userId, relId);
          return { ok: true, status: 200, body: res };
        } catch (err) {
          if (isDelegationErr(err)) return { ok: false, status: err.httpStatus, body: { id: err.id } };
          throw err;
        }
      }
      const r = await postToPeer({
        apiEndpoint: controlApiEndpoint,
        path: 'delegations/controlled-side/token',
        body: {},
        deps: { fetch: peerFetch, logger: getLogger('delegations:outbound') },
      });
      if (r.ok) return { ok: true, status: r.status, body: r.body };
      return { ok: false, status: r.status, body: (r as { body?: unknown }).body ?? null };
    });
  }

  // ---- marker gate for controlled-side methods ----------------------------

  function requireMarker (kind: string) {
    return function delegationMarkerGate (context: MethodContext, _params: unknown, _result: unknown, next: MethodNext) {
      const marker = context?.access?.clientData?.delegation;
      if (marker == null || marker.kind !== kind) {
        return next(errors.invalidAccessToken('This method requires a valid delegation ' + kind + ' credential', 403));
      }
      next();
    };
  }

  /**
   * THE SECURITY CRUX — genuine-login gate for detach + invite-cancel. Accepts
   * ONLY a clean B login: a `type:'personal'` access carrying NO forge-protected
   * `clientData.delegation` marker. A delegate PAT is also personal, so the type
   * check alone is insufficient — the marker's ABSENCE is the discriminator, and
   * the marker is forge-protected (create + update, all token classes), so a
   * clean personal token provably came from B's own login flow. A control access
   * (shared) is rejected by the type check. Violation → 403.
   */
  function requireGenuineLogin (context: MethodContext, _params: unknown, _result: unknown, next: MethodNext) {
    if (!delegation.isGenuineLoginAccess(context?.access)) {
      return next(new APIError(
        delegation.errorIds.DelegationErrorIds.GENUINE_LOGIN_REQUIRED,
        'This operation requires a direct login to this account; a delegated session cannot remove a delegation relationship',
        { httpStatus: 403 }));
    }
    next();
  }

  /**
   * No delegation chains: a delegated session (a personal access carrying ANY
   * `clientData.delegation` marker, an unknown kind included) may not act as
   * a delegate of another account. Runs after requirePersonalAccess, so an
   * app or shared token keeps its `forbidden`.
   */
  function refuseDelegatedSession (context: MethodContext, _params: unknown, _result: unknown, next: MethodNext) {
    if (!delegation.isGenuineLoginAccess(context?.access)) {
      return next(new APIError(
        delegation.errorIds.DelegationErrorIds.CHAIN_NOT_ALLOWED,
        'A delegated session cannot act as a delegate for this account: sign in to the account itself',
        { httpStatus: 403 }));
    }
    next();
  }

  /**
   * The token gate of a client-facing method (see CHAIN_REFUSED_METHODS and
   * DELEGATED_SESSION_OPEN_METHODS). An id in neither set fails the boot.
   */
  function clientGate (methodId: string): unknown[] {
    if (CHAIN_REFUSED_METHODS.has(methodId)) return [commonFns.requirePersonalAccess, refuseDelegatedSession];
    if (DELEGATED_SESSION_OPEN_METHODS.has(methodId)) return [commonFns.requirePersonalAccess];
    throw new Error('delegations: method ' + JSON.stringify(methodId) + ' is not classified for a delegated session (CHAIN_REFUSED_METHODS or DELEGATED_SESSION_OPEN_METHODS)');
  }

  // ======================================================= client-facing

  // requestAttach (B)
  api.register('delegations.requestAttach',
    ...clientGate('delegations.requestAttach'),
    async function (context: MethodContext, params: { delegateUsername?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        // An administrator account has no delegate (helpers/adminDelegation.ts).
        if (hasActiveGrant(await readRoleRow(require('storages').platformDB, context.user.id), Date.now())) {
          return next(adminAccountDelegationRefused());
        }
        const self = await selfIdentity(context.user.username);
        const deps = {
          mall,
          now: nowSeconds,
          idGen: newRelId,
          self,
          inviteTtlSeconds: DEFAULT_INVITE_TTL_SECONDS,
          resolveTarget,
          deliverInvite: makeDeliverInvite(),
          maxPendingInvitesSent: delegationLimits(config).maxPendingInvitesSent,
        };
        const delegationResult = await delegation.requestAttach(deps, {
          bUserId: context.user.id,
          bUsername: context.user.username,
          delegateUsername: String(params.delegateUsername || ''),
        });
        result.delegation = delegationResult;
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // acceptAttach (A)
  api.register('delegations.acceptAttach',
    ...clientGate('delegations.acceptAttach'),
    async function (context: MethodContext, params: { username?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const controlledUsername = String(params.username || '');
        const self = await selfIdentity(context.user.username);
        const deps = {
          mall,
          now: nowSeconds,
          idGen: newRelId,
          self,
          callControlledSide: makeCallControlledSide(controlledUsername),
        };
        const delegationResult = await delegation.acceptAttach(deps, {
          aUserId: context.user.id, aUsername: context.user.username, controlledUsername,
        });
        result.delegation = delegationResult;
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // refuseAttach (A)
  api.register('delegations.refuseAttach',
    ...clientGate('delegations.refuseAttach'),
    async function (context: MethodContext, params: { username?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const controlledUsername = String(params.username || '');
        const self = await selfIdentity(context.user.username);
        const deps = {
          mall,
          now: nowSeconds,
          idGen: newRelId,
          self,
          callControlledSide: makeCallControlledSide(controlledUsername),
        };
        await delegation.refuseAttach(deps, { aUserId: context.user.id, controlledUsername });
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // cancelInvite (B) — invite-status only. Cancelling a pending invite removes a
  // relationship record, so it is genuine-login-gated like detach (a delegate
  // PAT cannot cancel B's invites).
  api.register('delegations.cancelInvite',
    requireGenuineLogin,
    async function (context: MethodContext, params: { username?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const self = await selfIdentity(context.user.username);
        const deps = { mall, now: nowSeconds, self, resolveTarget, deliverInvite: makeDeliverInvite(), destroySession, logger };
        await delegation.cancelInvite(deps, {
          bUserId: context.user.id,
          bUsername: context.user.username,
          delegateUsername: String(params.username || ''),
        });
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // Account transfer: the owner's side of the handshake, run on the owner's
  // behalf once a beneficiary claimed the account with its mailed link.
  setTransferDelegation({
    async invite (owner: { id: string; username: string }, delegateUsername: string, ttlSeconds: number) {
      try {
        const self = await selfIdentity(owner.username);
        // The cap is given for completeness: a transfer request is outside it.
        const deps = { mall, now: nowSeconds, idGen: newRelId, self, inviteTtlSeconds: ttlSeconds, resolveTarget, deliverInvite: makeDeliverInvite(), maxPendingInvitesSent: delegationLimits(config).maxPendingInvitesSent };
        const res = await delegation.requestAttach(deps, { bUserId: owner.id, bUsername: owner.username, delegateUsername, purpose: TRANSFER_INVITE_PURPOSE });
        const anchor = await delegation.store.findAnchorByDelegate(mall, owner.id, delegateUsername);
        return { relId: res.relId, hostSlug: anchor?.content?.delegate?.hostSlug };
      } catch (err) { throw toApiError(err); }
    },
    async stateOf (owner: { id: string; username: string }, delegateUsername: string) {
      const anchor = await delegation.store.findAnchorByDelegate(mall, owner.id, delegateUsername);
      if (anchor == null) return { status: 'none' as const };
      const content = anchor.content as { relId: string; status: string; delegate?: { hostSlug?: string } };
      const status = (['active', 'invite', 'stale'].includes(content.status) ? content.status : 'none') as 'active' | 'invite' | 'stale' | 'none';
      const out: { status: typeof status; relId: string; hostSlug?: string; expired?: boolean } = { status, relId: content.relId, hostSlug: content.delegate?.hostSlug };
      if (status === 'invite') {
        const capability = await delegation.store.findMarkerAccess(mall, owner.id, content.relId, delegation.CLIENTDATA_KIND.INVITE_CAPABILITY);
        out.expired = capability == null || (typeof capability.expires === 'number' && capability.expires <= nowSeconds());
      }
      return out;
    },
    async withdraw (owner: { id: string; username: string }, delegateUsername: string) {
      try {
        const anchor = await delegation.store.findAnchorByDelegate(mall, owner.id, delegateUsername);
        if (anchor == null || (anchor.content as { status?: string }).status !== delegation.STATUS.INVITE) return;
        const self = await selfIdentity(owner.username);
        const deps = { mall, now: nowSeconds, self, resolveTarget, deliverInvite: makeDeliverInvite(), destroySession, logger };
        await delegation.cancelInvite(deps, { bUserId: owner.id, bUsername: owner.username, delegateUsername });
      } catch (err) { throw toApiError(err); }
    }
  });

  // listDelegates (B)
  api.register('delegations.listDelegates',
    ...clientGate('delegations.listDelegates'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const r = await delegation.listDelegates(mall, context.user.id, nowSeconds());
        result.delegates = r.delegates;
        // Only when a read was cut: the key is absent otherwise.
        if (r.truncated === true) result.truncated = true;
        next();
        // Delegates not checked lately: the next list shows one found gone as stale.
        recheckAfterList('delegates', String(context.user.id));
      } catch (err) { next(toApiError(err)); }
    });

  // listControlled (A)
  api.register('delegations.listControlled',
    ...clientGate('delegations.listControlled'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const r = await delegation.listControlled(mall, context.user.id, nowSeconds());
        result.controlled = r.controlled;
        if (r.truncated === true) result.truncated = true;
        next();
        // Controlled accounts not checked lately: one that no longer holds the relationship turns stale.
        recheckAfterList('controlled', String(context.user.id));
      } catch (err) { next(toApiError(err)); }
    });

  // getToken (A) — issue a delegate PAT for an active controlled account. The
  // control endpoint is loaded server-side (never sent to A's client); the PAT +
  // B's apiEndpoint are returned so A's client can talk to B's core directly.
  // A delegated session of A is refused (no chains).
  api.register('delegations.getToken',
    ...clientGate('delegations.getToken'),
    async function (context: MethodContext, params: { username?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const controlledUsername = String(params.username || '');
        const deps = {
          mall,
          now: nowSeconds,
          callControl: makeCallControl(controlledUsername, context.user.username, String(context.user.id)),
        };
        const res = await delegation.getToken(deps, { aUserId: context.user.id, controlledUsername });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // createAccount (A) — create a brand-new controlled account, active at birth.
  // A picks the target core (default = A's own core), pre-provisions the notify
  // channel, and calls the target core (same-core direct / cross-core system
  // endpoint); on success A stores the active mirror. Optional email + optional
  // password (random hash → reachable only via delegates until one sets a real
  // password). Personal token of A itself: a delegated session of A is refused
  // (no chains).
  api.register('delegations.createAccount',
    ...clientGate('delegations.createAccount'),
    async function (context: MethodContext, params: { username?: string; email?: string; password?: string; core?: string; language?: string; invitationToken?: string; emailProof?: string }, result: Record<string, unknown>, next: MethodNext) {
      const platformDB = require('storages').platformDB;
      const counterKey = 'delegation-create/' + context.user.id;
      let counted = false;
      // The account was created and could not be removed: it exists.
      let createdAndKept = false;
      try {
        // The registration rules, checked here before the target core is
        // called (and again by the core that creates the account).
        const requested = String(params.username || '').trim();
        if (requested !== '') await assertDelegatedUsernameAllowed(requested);
        // No params schema: the types and bounds registration applies.
        assertCreateAccountParams(params);
        const limits = delegationLimits(config);
        // Registration is closed while the platform setup is pending: so is
        // this way of creating an account, unless the platform opts out.
        if (limits.followRegistrationPolicy && await registrationClosedBySetup(config, platformDB)) {
          return next(errors.forbidden(REGISTRATION_CLOSED_BY_SETUP));
        }
        // Accounts one account creates a day, platform-wide (the counter is
        // in the platform store, keyed by the account id).
        const now = Date.now();
        const refusedUntil = await platformDB.bumpWindowedCounter(counterKey, limits.accountCreationMaxPerDay, DAY_MS, now);
        if (refusedUntil != null) {
          throw delegation.attach.delegationError(delegation.errorIds.DelegationErrorIds.TOO_MANY_ACCOUNTS_CREATED,
            'This account created ' + limits.accountCreationMaxPerDay + ' accounts in a day, the most it may', 429,
            { limit: limits.accountCreationMaxPerDay, retryAfterSeconds: Math.max(1, Math.ceil((refusedUntil - now) / 1000)) });
        }
        counted = true;
        const self = await selfIdentity(context.user.username);
        const deps = {
          mall,
          now: nowSeconds,
          idGen: newRelId,
          self,
          resolveTargetCore,
          callCreateAccount: makeCallCreateAccount(),
          undoCreatedAccount: async (target: { isSelf: boolean; host?: string }, created: CreatedAccount) => {
            createdAndKept = true;
            const gone = await undoCreatedAccount(target, created, { username: context.user.username, userId: String(context.user.id) });
            createdAndKept = !gone;
            return gone;
          },
        };
        const res = await delegation.createControlledAccount(deps, {
          aUserId: context.user.id,
          aUsername: context.user.username,
          username: String(params.username || ''),
          email: params.email,
          password: params.password,
          core: params.core,
          language: params.language,
          ...(params.invitationToken != null ? { invitationToken: String(params.invitationToken) } : {}),
          // Read by the creating core where its registration requires a proved address.
          ...(typeof params.emailProof === 'string' ? { emailProof: params.emailProof } : {}),
        });
        Object.assign(result, res);
        next();
      } catch (err) {
        // A failed creation gives its count back, except a wrong invitation
        // token or a unique value (the email) held by another account: those
        // cost one, which bounds token guessing and "has this address an
        // account" probing through here. A creation whose answer was lost
        // between cores also gives it back (the account may exist): an
        // under-count of at most the calls in flight. An account created
        // that this account could not record, and that could not be
        // removed, exists: it keeps its count.
        if (counted && !createdAndKept && !(isDelegationErr(err) && COUNTED_REFUSALS.has(err.id))) {
          await platformDB.releaseWindowedCounter(counterKey).catch(() => {});
        }
        next(toApiError(err));
      }
    });

  // detachDelegate (B) — THE authoritative teardown, genuine-login-gated. Active
  // relationship → full B-side teardown (PAT session + access, control access,
  // capability sweep, anchor) then best-effort A-notify; pending invite → cancel.
  api.register('delegations.detachDelegate',
    requireGenuineLogin,
    async function (context: MethodContext, params: { username?: string; keepAccessIds?: unknown }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const delegateUsername = String(params.username || '');
        const self = await selfIdentity(context.user.username);
        const deps = {
          mall,
          now: nowSeconds,
          self,
          destroySession,
          resolveTarget,
          deliverInvite: makeDeliverInvite(),
          notifyDetach: makeNotifyDetach(delegateUsername),
          notifyConsentGrantsRevoked,
          logger,
        };
        const outcome = await delegation.detachDelegate(deps, {
          bUserId: context.user.id,
          bUsername: context.user.username,
          delegateUsername,
          keepAccessIds: params.keepAccessIds,
        });
        if (outcome.revokedChildAccesses) {
          logger.info('detach revoked ' + outcome.revokedChildAccesses + ' access(es) granted through the delegation' +
            (outcome.revokedConsentGrants ? ', ' + outcome.revokedConsentGrants + ' of them consent grant(s), requesters notified' : ''));
        }
        if (outcome.keptConsentGrants) {
          logger.info('detach kept ' + outcome.keptConsentGrants + ' consent grant(s) at the owner\'s request');
        }
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // dismissControlled (A) — local housekeeping: drop a `stale` mirror row. NOT a
  // detach (removes no authority, never touches B). Personal token (PATs count).
  api.register('delegations.dismissControlled',
    ...clientGate('delegations.dismissControlled'),
    async function (context: MethodContext, params: { username?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        await delegation.dismissControlledMirror(mall, context.user.id, String(params.username || ''));
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // ======================================================= controlled-side

  // issueToken — A's core → B's core (bearer = control access). Mints/refreshes
  // the delegate PAT on B (session-backed personal access). Also reachable as a
  // direct public call by a control bearer — that is fine, it IS the credential.
  // The delegate identity compared here is the control marker's, stamped from
  // the anchor: it cannot tell whether the account behind the name still
  // holds the relationship, so the verifyDelegate check does (a bearer kept
  // past the delegate account's deletion mints nothing, and the
  // relationship's credentials here are retired).
  api.register('delegations.issueToken',
    requireMarker('control'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const marker = context.access?.clientData?.delegation;
        const res = await delegation.handleIssueToken(
          { mall, now: nowSeconds, mintSession, sessionAlive, destroySession, verifyDelegate, logger },
          {
            bUserId: context.user.id,
            bUsername: context.user.username,
            relId: String(marker?.relId),
            expectDelegateUsername: marker?.delegate?.username,
          });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // acceptResponse — A's core → B's core (bearer = invite capability)
  api.register('delegations.acceptResponse',
    requireMarker('invite-capability'),
    async function (context: MethodContext, params: { relId?: string; delegate?: { username: string; hostSlug: string }; notifyApiEndpoint?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = context.access?.clientData?.delegation?.relId ?? params.relId;
        const res = await delegation.handleAcceptResponse({ mall, now: nowSeconds, acceptCheck, logger }, {
          bUserId: context.user.id,
          relId: String(relId),
          delegate: params.delegate!,
          notifyApiEndpoint: params.notifyApiEndpoint,
        });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // refuseResponse — A's core → B's core (bearer = invite capability)
  api.register('delegations.refuseResponse',
    requireMarker('invite-capability'),
    async function (context: MethodContext, params: { relId?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = context.access?.clientData?.delegation?.relId ?? params.relId;
        const res = await delegation.handleRefuseResponse({ mall, now: nowSeconds }, {
          bUserId: context.user.id, relId: String(relId),
        });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // acceptComplete — A's core → B's core (bearer = invite capability). Best-effort
  // capability GC after A commits its mirror; idempotent (already gone → ok).
  api.register('delegations.acceptComplete',
    requireMarker('invite-capability'),
    async function (context: MethodContext, params: { relId?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = context.access?.clientData?.delegation?.relId ?? params.relId;
        const res = await delegation.handleAcceptComplete({ mall, now: nowSeconds }, {
          bUserId: context.user.id, relId: String(relId),
        });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // notifyDetach — B's core → A's core (bearer = notify marker). Best-effort
  // teardown mirror-sync: drops A's mirror + notify access for the relationship.
  api.register('delegations.notifyDetach',
    requireMarker('notify'),
    async function (context: MethodContext, params: { relId?: string }, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = context.access?.clientData?.delegation?.relId ?? params.relId;
        const res = await delegation.handleDetachNotify({ mall, now: nowSeconds }, {
          aUserId: context.user.id, relId: String(relId),
        });
        Object.assign(result, res);
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // getRelationshipStatus: B's core → A's core (bearer = notify marker), at
  // `delegate-side/status`. Whether this account holds the relationship the
  // notify credential names: the status of its record of it (`none` when it
  // has none) and the account's id. Read only. A later account of the same
  // name holds no such credential, so it can never answer for the
  // relationship (see delegation/src/verify.ts). Audited on this account like
  // any call, though its volume is driven by the other side: every token
  // issue and list check of the controlled account makes one.
  api.register('delegations.getRelationshipStatus',
    requireMarker('notify'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = String(context.access?.clientData?.delegation?.relId ?? '');
        let status: string | null = null;
        if (relId !== '') {
          try {
            const rows = await delegation.store.listMirrorsStored(mall, context.user.id, { relId, limit: 2 });
            status = rows[0]?.content?.status ?? null;
          } catch (err) {
            if (!isNoRecordsError(err)) throw err;
          }
        }
        Object.assign(result, delegation.mirrorStatusAnswer(status, String(context.user.id)));
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // releaseControl — A's core → B's core (bearer = control access), sent when
  // the delegate account is deleted: ends THIS relationship on B (the marker's
  // relId, nothing else) exactly as B's own detach would with nothing kept.
  // The control bearer can already issue an owner-equivalent token, so ending
  // its own relationship adds no power.
  api.register('delegations.releaseControl',
    requireMarker('control'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const marker = context.access?.clientData?.delegation;
        const delegateUsername = String(marker?.delegate?.username ?? '');
        const deps = {
          mall,
          now: nowSeconds,
          self: await selfIdentity(context.user.username),
          destroySession,
          resolveTarget,
          deliverInvite: makeDeliverInvite(),
          notifyDetach: makeNotifyDetach(delegateUsername),
          notifyConsentGrantsRevoked,
          logger,
        };
        const outcome = await delegation.releaseRelationship(deps, {
          bUserId: context.user.id,
          bUsername: context.user.username,
          relId: String(marker?.relId),
          delegateUsername,
        });
        result.released = outcome.released;
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // controlledStatus — A's core → B's core (bearer = control access): whether
  // B has a primary email, i.e. a way back in (a password reset) if its
  // delegate goes. Answered only while the relationship's anchor is active,
  // as issueToken: a control access left without one answers
  // `delegation-not-active` (410), nothing about the account.
  api.register('delegations.controlledStatus',
    requireMarker('control'),
    async function (context: MethodContext, _params: unknown, result: Record<string, unknown>, next: MethodNext) {
      try {
        const relId = String(context.access?.clientData?.delegation?.relId ?? '');
        const anchor = relId === '' ? null : await delegation.store.findAnchorByRelId(mall, context.user.id, relId);
        if ((anchor?.content as { status?: string } | undefined)?.status !== delegation.STATUS.ACTIVE) {
          throw delegation.attach.delegationError(delegation.errorIds.DelegationErrorIds.NOT_ACTIVE,
            'This delegation relationship is not active', 410);
        }
        result.hasEmail = await accountHasEmail(String(context.user.id));
        next();
      } catch (err) { next(toApiError(err)); }
    });

  // undoCreation: A's core → B's core (bearer = control access), sent when
  // the delegate's core could not record the account its creation made:
  // erases this account while it is exactly what that creation left (its
  // relationship active, made by that creation with this very control
  // access, at most a few minutes old, untouched by anyone), as a creation
  // rolled back. The account acted on is the one the bearer authenticates,
  // never a name from the body; the body adds only an echo of the relId and
  // the invitation token to give back. Audited without the account (as
  // auth.delete): the account is gone when the call is recorded. A refusal
  // (the account stays) is not in the account's own trail: it is logged
  // here, for this core's operator.
  api.register('delegations.undoCreation',
    requireMarker('control'),
    async function (context: MethodContext, params: { relId?: unknown; invitationToken?: unknown } | null, result: Record<string, unknown>, next: MethodNext) {
      const marker = context.access?.clientData?.delegation;
      try {
        const res = await delegation.handleUndoCreation(await buildUndoCreationDeps(), {
          bUserId: String(context.user.id),
          bUsername: context.user.username,
          relId: String(marker?.relId ?? ''),
          delegate: { username: marker?.delegate?.username, hostSlug: marker?.delegate?.hostSlug },
          controlAccessId: accessBaseId(context.access?.id) ?? '',
          requestedRelId: params?.relId,
          invitationToken: params?.invitationToken,
        });
        result.undone = res.undone;
        next();
      } catch (err) {
        if (isDelegationErr(err)) {
          logger.warn('delegations.undoCreation refused: the account stays', {
            relId: String(marker?.relId ?? ''), username: context.user.username, refusal: err.id,
          });
        }
        next(toApiError(err));
      }
    });

  // An address the account can receive its password reset on: the primary
  // one. An address added and never proved gets no such mail.
  async function accountHasEmail (userId: string): Promise<boolean> {
    const primary = await usersRepository.getOnePropertyValue(userId, 'email');
    return typeof primary === 'string' && primary.trim().length > 0;
  }

  // ======================================================= account deletion

  // An account this one controls as delegate, with no (primary) email, would be left
  // without any way in once its delegate is deleted (an account created by
  // its delegate has no usable password until its owner sets one): the
  // deletion is held until an email is set on it. On another core the
  // controlled account's core is asked through the control access; a core
  // that cannot answer (older version, unreachable) does not hold it, except
  // in a strict check (account erasure by an administrator session), where
  // an account that could not be checked holds it (`unavailable`, with the
  // relationship ids, never the peer's answer).
  setDeletionGuard('delegation', async function controlledAccountsWithoutEmail (account: { id: string; username: string }, options?: { strict?: boolean }) {
    const strict = options?.strict === true;
    const withoutEmail: string[] = [];
    const unchecked: string[] = [];
    // The active relationships only, read by status: pending invites never
    // push one out of the read. A read cut short holds the deletion (fails
    // closed): what it did not see cannot be checked.
    const active = await delegation.store.readAllStored('mirror', mall, account.id, delegation.STATUS.ACTIVE);
    if (active.truncated) {
      logger.warn('account deletion: too many controlled accounts to check them, holding the deletion');
      return {
        message: 'This account controls too many accounts to check them: contact the platform administrator.',
        data: { unavailable: true },
      };
    }
    for (const stored of active.events) {
      const mirror = await delegation.store.openRecord(mall, account.id, stored);
      const m = mirror.content;
      if (m?.status !== delegation.STATUS.ACTIVE) continue;
      const controlledUsername = String(m.controlled?.username ?? '');
      let target: Awaited<ReturnType<typeof resolveTarget>> | null = null;
      try { target = await resolveTarget(controlledUsername); } catch (_e) { /* asked through the control access below */ }
      if (target != null && !target.found) continue;
      if (target != null && target.isSelf && target.userId != null) {
        if (!(await accountHasEmail(target.userId))) withoutEmail.push(controlledUsername);
        continue;
      }
      if (m.controlApiEndpoint == null) {
        if (strict) unchecked.push(String(m.relId ?? ''));
        continue;
      }
      const r = await postToPeer({
        apiEndpoint: m.controlApiEndpoint,
        path: 'delegations/controlled-side/status',
        body: {},
        deps: { fetch: peerFetch, timeoutMs: 5000, logger: getLogger('delegations:outbound') },
      });
      const hasEmail = (r.body as { hasEmail?: unknown } | null)?.hasEmail;
      // The controlled account's core holds no active relationship for it:
      // nothing there depends on this account.
      const peerBody = r.body as { id?: unknown; error?: { id?: unknown } } | null;
      if (r.status === 410 && (peerBody?.error?.id ?? peerBody?.id) === delegation.errorIds.DelegationErrorIds.NOT_ACTIVE) continue;
      if (r.ok && hasEmail === false) {
        withoutEmail.push(controlledUsername);
      } else if (!r.ok || typeof hasEmail !== 'boolean') {
        logger.warn('account deletion: could not check whether a controlled account on another core has an email (' + (strict ? 'holding the deletion' : 'not holding the deletion') + ')', { relId: m.relId, status: r.status });
        if (strict) unchecked.push(String(m.relId ?? ''));
      }
    }
    if (withoutEmail.length > 0) {
      return {
        message: 'This account controls accounts with no email, which would be left without any way in: set an email on them first.',
        data: { controlledAccountsWithoutEmail: withoutEmail, ...(unchecked.length > 0 ? { unavailable: true, uncheckedRelationships: unchecked } : {}) },
      };
    }
    if (unchecked.length > 0) {
      return {
        message: 'Whether the accounts this account controls on another core have an email could not be checked (their core did not answer): try again later.',
        data: { unavailable: true, uncheckedRelationships: unchecked },
      };
    }
    return null;
  });

  // What a deleted account's relationships left on OTHER accounts. As a
  // delegate it holds, on each controlled account, a control access, a
  // personal token and what it granted: on this core they are removed here,
  // on another core the release is sent through the relationship's control
  // access. As a controlled account it tells each delegate the relationship is
  // gone. A failure is logged and the deletion goes on. A delivery to another
  // core is not awaited by its step (the deletion waits for it a few seconds
  // at most, trackTeardownDelivery); one that fails for a reason worth a
  // retry (unreachable, timeout, 5xx, 408 / 429) is queued in the core's
  // deletion outbox, which the retry loop delivers for up to 30 hours (the
  // row needs nothing of the account, so it is written even after the wait);
  // with the retry loop off (`cmc.retryLoop.enabled`) it is logged, not queued.
  // An answer that the credential is already gone settles it; another 4xx is
  // the peer's answer, not retried.
  function deliverOrQueue (account: { id: string }, what: string, delivery: { apiEndpoint: string; path: string; body: Record<string, unknown> }): void {
    const outbound = { fetch: peerFetch, logger: getLogger('delegations:outbound') };
    trackTeardownDelivery((async () => {
      let r: { ok: boolean; status?: number; reason?: string; body?: unknown; retryAfterMs?: number };
      try {
        r = await postToPeer({ ...delivery, deps: outbound });
      } catch (_e) {
        // An endpoint that does not parse: nothing to retry.
        logger.warn('account deletion: ' + what + ' not sent (its endpoint does not parse)');
        return;
      }
      if (r.ok) return;
      if (cmc.outbound.isPeerAccessGone(r)) {
        logger.info('account deletion: ' + what + ' settled, the credential is already gone on the other side');
        return;
      }
      if (!cmc.isRetryableFailure(r)) {
        logger.warn('account deletion: ' + what + ' not delivered', { status: r.status });
        return;
      }
      // Without the retry loop nothing would deliver, retire or prune the row
      // (it holds the relationship's credential): it is not written.
      if (config.get('cmc:retryLoop:enabled') !== true) {
        logger.warn('account deletion: ' + what + ' not delivered, not queued (retry loop disabled: cmc.retryLoop.enabled)', { status: r.status });
        return;
      }
      await cmc.retryQueue.enqueueDeletionNotice({
        deletedUserId: account.id,
        accessId: null,
        delivery,
        failureReason: 'delegation-teardown-delivery-failed',
        failureDetail: { peerReason: r.reason, status: r.status, ...(typeof r.retryAfterMs === 'number' ? { retryAfterMs: r.retryAfterMs } : {}) },
        deps: { outbox: await getDeletionNoticesLocal(), logger: getLogger('delegations:outbound') },
      });
      logger.info('account deletion: ' + what + ' not delivered, queued for retry', { status: r.status });
    })().catch((err: unknown) => { logger.warn('account deletion: ' + what + ' failed', { error: err instanceof Error ? err.name : 'unknown' }); }));
  }

  // Nothing is sent back to the account being deleted: its records are erased next.
  const noDelivery = async () => ({ ok: true, status: 200, body: null });

  async function releaseAsDeletedDelegate (account: { id: string; username: string }, mirror: { relId: string; status?: string; controlled?: { username?: string }; controlApiEndpoint?: string; capabilityUrl?: string }): Promise<void> {
    const controlledUsername = String(mirror.controlled?.username ?? '');
    let target: Awaited<ReturnType<typeof resolveTarget>> | null = null;
    try { target = await resolveTarget(controlledUsername); } catch (_e) { /* not resolvable here: the endpoint path below */ }
    if (target != null && !target.found) return;
    if (target != null && target.isSelf && target.userId != null) {
      const deps = {
        mall,
        now: nowSeconds,
        self: await selfIdentity(controlledUsername),
        destroySession,
        resolveTarget,
        deliverInvite: noDelivery,
        notifyDetach: noDelivery,
        notifyConsentGrantsRevoked,
        logger,
      };
      const outcome = await delegation.releaseRelationship(deps, {
        bUserId: target.userId,
        bUsername: controlledUsername,
        relId: mirror.relId,
        delegateUsername: account.username,
        delegateUserId: account.id,
      });
      if (outcome.released) logger.info('account deletion: delegation released on a controlled account of this core', { relId: mirror.relId });
      return;
    }
    if (mirror.status === delegation.STATUS.ACTIVE && mirror.controlApiEndpoint != null) {
      deliverOrQueue(account, 'delegation release', {
        apiEndpoint: mirror.controlApiEndpoint, path: 'delegations/controlled-side/release', body: {},
      });
    } else if (mirror.status === delegation.STATUS.INVITE && mirror.capabilityUrl != null) {
      deliverOrQueue(account, 'delegation invite refusal', {
        apiEndpoint: mirror.capabilityUrl, path: 'delegations/controlled-side/refuse-response', body: { relId: mirror.relId },
      });
    }
  }

  async function notifyDelegateOfDeletedAccount (account: { id: string; username: string }, anchor: { relId: string; status?: string; delegate?: { username?: string }; notifyApiEndpoint?: string }): Promise<void> {
    const delegateUsername = String(anchor.delegate?.username ?? '');
    const target = await resolveTarget(delegateUsername);
    if (!target.found) return;
    if (anchor.status === delegation.STATUS.INVITE) {
      // The invite cancel goes through the core-to-core system endpoint, not
      // a relationship credential: sent once (the delegate's record expires
      // with the invite, and its accept is then refused).
      const delivery = makeDeliverInvite()(target, {
        action: 'cancel',
        relId: anchor.relId,
        controlled: { username: account.username, hostSlug: (await selfIdentity(account.username)).hostSlug },
        delegateUsername,
      });
      if (target.isSelf) {
        await delivery;
      } else {
        trackTeardownDelivery(delivery
          .then((r: { ok: boolean; status?: number }) => { if (!r.ok) logger.warn('account deletion: delegation invite cancel not delivered', { status: r.status }); })
          .catch((err: unknown) => { logger.warn('account deletion: delegation invite cancel failed', { error: err instanceof Error ? err.name : 'unknown' }); }));
      }
      return;
    }
    if (anchor.notifyApiEndpoint == null) return;
    if (target.isSelf) {
      await makeNotifyDetach(delegateUsername)(anchor.notifyApiEndpoint, anchor.relId);
      return;
    }
    deliverOrQueue(account, 'delegation detach notice', {
      apiEndpoint: anchor.notifyApiEndpoint, path: 'delegations/controlled-side/detach-notify', body: {},
    });
  }

  /**
   * Every record of `kind` of the deleted account (no ceiling), each opened
   * and handed to `visit`. The steps can delete the account's own records
   * while the walk runs (a release sent to another core has that core's
   * detach notice come back and delete the mirror here), so every page is
   * read before the first visit (`eachStoredRecord`): no page shifts, no
   * record is skipped. A page that cannot be read is logged, the records read
   * before it are still visited; the deletion goes on.
   */
  async function eachRecordOfDeletedAccount (kind: 'mirror' | 'anchor', account: { id: string }, visit: (content: Record<string, unknown>) => Promise<void>): Promise<void> {
    const now = nowSeconds();
    const { readError } = await delegation.store.eachStoredRecord(kind, mall, account.id, async (stored: { content?: Record<string, unknown> }) => {
      // An expired invite: nothing left to refuse or cancel on the other side.
      if (delegation.store.isExpiredInvite(stored, now)) return;
      let record;
      try {
        record = await delegation.store.openRecord(mall, account.id, stored);
      } catch (err) {
        logger.warn('account deletion: a delegation record not readable (deletion continues)', { kind, error: String((err as Error)?.message ?? err) });
        return;
      }
      await visit(record.content);
    });
    if (readError != null) {
      logger.warn('account deletion: delegation records not readable (deletion continues)', { kind, error: String((readError as Error)?.message ?? readError) });
    }
  }

  setDeletionTeardownStep('delegation', async function teardownDelegationsOfDeletedAccount (account: { id: string; username: string }) {
    await eachRecordOfDeletedAccount('mirror', account, async (content) => {
      try {
        await releaseAsDeletedDelegate(account, content as Parameters<typeof releaseAsDeletedDelegate>[1]);
      } catch (err) {
        logger.warn('account deletion: delegation release failed (deletion continues)', {
          relId: content?.relId, error: String((err as Error)?.message ?? err),
        });
      }
    });
    await eachRecordOfDeletedAccount('anchor', account, async (content) => {
      try {
        await notifyDelegateOfDeletedAccount(account, content as Parameters<typeof notifyDelegateOfDeletedAccount>[1]);
      } catch (err) {
        logger.warn('account deletion: delegation detach notice failed (deletion continues)', {
          relId: content?.relId, error: String((err as Error)?.message ?? err),
        });
      }
    });
  });

  logger.debug('delegations.* methods registered');
}
