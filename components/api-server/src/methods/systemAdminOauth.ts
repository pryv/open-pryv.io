/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ResultBag } from './_types.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';
import { auditAs, actorOf, auditAdminAct, setAuditDetails, inActorTrail, wrap } from './helpers/adminAudit.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import { activeGrants, ROLE_PERMISSIONS } from 'business/src/admin/roles.ts';
import type { Role } from 'business/src/admin/roles.ts';
import { SCOPE_PLATFORM, hostingsOf, scopeCoversRegions } from 'business/src/admin/scopes.ts';
import { ConcurrentUpdateError } from 'business/src/admin/store.ts';
import { factory as errors, APIError } from 'errors';
import { ready } from '@pryv/boiler';
import * as storages from 'storages';
import { getMall } from 'mall';
import type { OAuthClient } from 'oauth2/src/storage.ts';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { getClient, listClients } from 'oauth2/src/clientRegistry.ts';
import {
  resolveClientValidation, reviewStands, validationDigest, readPublisher, listPublishers, listUnreadablePublishers, decidePublisher,
  PublisherDecisionError, PUBLISHER_STATUSES, PREFIX_PUBLISHER, publisherIdProblem, publisherRegionsProblem, reviewReasonProblem,
  VALIDATION_LEVELS, REGION_KEY_RE, getPublisher, clientValidationLevel
} from 'oauth2/src/clientValidation.ts';
import type { PublisherRecord, PublisherRow } from 'oauth2/src/clientValidation.ts';
import {
  approveClient, withdrawReview, setClientStatus, inReviewQueue, ClientReviewError,
  readSubmission, approveSubmission, rejectSubmission
} from 'oauth2/src/clientReview.ts';
import type { ReviewOutcome, Submission } from 'oauth2/src/clientReview.ts';
import type { DraftEvent } from 'oauth2/src/developer/apps.ts';
import { indexedClientIds } from 'oauth2/src/developer/apps.ts';
import { audiencesOutsideBound } from 'oauth2/src/developer/config.ts';
import { computeThumbprint, validatePublicJwk } from 'oauth2/src/jwks.ts';
import { noticeDecision, localUsernameOf } from './helpers/oauthReviewNotice.ts';
import type { NoticeOutcome } from './helpers/oauthReviewNotice.ts';
import { reviewConflictOf, conflictRefusal, conflictLabel, ownerNotHere } from './helpers/reviewConflict.ts';
import type { ReviewConflict } from './helpers/reviewConflict.ts';

/**
 * Methods of the OAuth client and publisher review (routes in
 * routes/system-admin-oauth.ts, method ids declared in
 * audit/src/apiMethods/adminOauth.ts). Audit steps:
 * methods/helpers/adminAudit.ts. The acts themselves are the ones the CLI
 * runs (oauth2/src/clientReview.ts, `decidePublisher`).
 *
 *   system.oauthClients.list                the clients (queue: those waiting for a reviewer; filters, a page, the total)
 *   system.oauthClients.get                 one client as `show` prints it, its level, digest and trail
 *   system.oauthClients.approve             validate it as reviewed (the digest shown) and approve held changes
 *   system.oauthClients.unvalidate          withdraw a developer's client app review
 *   system.oauthClients.suspend             suspend it
 *   system.oauthClients.resume              resume it
 *   system.oauthClients.getSubmission       the submission a developer's client waits with, and its diff
 *   system.oauthClients.approveSubmission   approve that submission (the digest shown)
 *   system.oauthClients.rejectSubmission    reject it (the digest shown, a reason)
 *   system.publishers.list                  the publisher rows (a filter, a page, the total)
 *   system.publishers.get                   one publisher row and its trail
 *   system.publishers.set                   a decision about a publisher
 *
 * Region rule: the gate checked the route's permission; a method then keeps
 * to the rows covered by the caller's replicated grants that hold that
 * permission (`scopeCoversRegions`: scope `platform`, or `region:<r>` covering
 * every region the row lists; a row listing no region needs `platform`).
 * Local grants never give these permissions. The admin key (scope `full`)
 * acts at scope `platform`. A row out of reach answers 404, as a missing one.
 *
 * Submissions (`pending` on a developer's client): the draft event lives in
 * the owner's account, so reading and approving a submission are served by
 * the owner's home core only (another core answers 421 `not-home-core`: the
 * caller sends the request to the account's core). Rejecting needs the row
 * only: with the admin key it is valid on any core; for an administrator
 * session the separation check below sends it to the owner's home core too.
 *
 * Each act is recorded in the platform trail with `{ target, diff }`, in the
 * acting administrator's own trail, and in the trail of the client's owner
 * (`oauth.client.reviewed`, only for an act that changed the client) or of the
 * publisher (`oauth.publisher.reviewed`) when that account is on this core:
 * there the act, the statuses and the reviewer's reason, the actor named
 * `platform-administrator` only (never the administrator's account). A
 * decision that changed a developer's client, or changed a publisher's
 * status, also leaves, on the account's home core only, a notice event in
 * the account's developer space and one mail (helpers/oauthReviewNotice.ts);
 * the answer says what was left (`notified: { event, mail }`). The records
 * are set before the notice, whose mail is waited for a few seconds at most.
 * A publisher decision is noticed only to an account that entered the
 * developer space itself (accepted developer terms, asked for a publisher
 * validation, or holds a developer client); about any other account it is
 * recorded and nothing is written in the account nor mailed.
 *
 * The read of a submission is a read of the owner's account (its draft
 * event): it is recorded in the platform trail (`target: { clientId,
 * draftEventId }`), unlike the other reads here, which read platform rows.
 *
 * A publisher decision counts for every client of the account on every
 * core: creating a publisher row needs scope `platform`; a reviewer scoped to
 * a region decides the rows assigned to its region.
 *
 * Separation of duties (helpers/reviewConflict.ts): an administrator session
 * whose account owns the client or is the publisher, is an active delegate
 * of that account, holds an active membership of it (a team member of a
 * group account), or is an active delegate of such a member (a member whose
 * account is on the owner's home core), is refused every act but `suspend` (403
 * `review-conflict-of-interest`, `data.reason`). For a session these acts are
 * decided on the owner's home core only (another core: 421 `not-home-core`,
 * `data.check: 'review-conflict'`; a failed lookup: 503
 * `review-conflict-unavailable`). A developer's client naming no owner is
 * refused to a session. `suspend` stays open: it only stops a client, and
 * lifting it (`resume`) is covered. The admin key holds no account and is
 * not concerned.
 */

type ConfigReader = { get: (key: string) => unknown };
type OauthContext = AdminAuditContext & { adminSubject?: AdminSubject };

const CLIENT_ID_MAX_LENGTH = 1024;
/** Who acted, as the reviewed account's own trail says it (never the administrator's account). */
const REVIEWED_BY = 'platform-administrator';
const LIST_LIMIT_MAX = 1000;
const ORIGINS = ['operator', 'metadata-document', 'developer'];
const STATUSES = ['active', 'suspended', 'review'];
const BOOLEANS: readonly unknown[] = ['true', 'false', true, false];
/**
 * The `region` filter's value for the rows listing no region (every region).
 * A row's region keys start with a letter or a digit (`REGION_KEY_RE`, the
 * grammar the client registry holds rows to), so `-` is never one of them.
 */
const NO_REGION = '-';

/**
 * The scopes of the caller's grants that give `permission` (empty: none). A
 * session: its replicated grants whose role holds it, provided this core's
 * gate gives it (the local policy may withhold it). The admin key: `platform`.
 */
export function reviewScopes (subject: AdminSubject | undefined, permission: AdminPermission, now: number = Date.now()): string[] {
  if (subject == null || !subject.permissions.has(permission)) return [];
  if (subject.kind === 'key') return [SCOPE_PLATFORM];
  if (subject.kind !== 'session' || subject.role == null) return [];
  return activeGrants(subject.role, now)
    .filter((g) => (ROLE_PERMISSIONS[g.role as Role] as readonly string[]).includes(permission))
    .map((g) => g.scope);
}

/** Whether one of `scopes` covers every region of `regions` (no regions: `platform` only). */
export function coversRegions (scopes: readonly string[], regions: readonly string[] | null | undefined, config: ConfigReader): boolean {
  const hostings = hostingsOf(config);
  return scopes.some((s) => scopeCoversRegions(s, regions, hostings));
}

/** `limit` (1 to 1000) and `skip` (0 or more) of a list, both optional (none: every row, as before). */
function pageOf (params: Record<string, unknown>): { ok: true; limit: number | null; skip: number } | { ok: false; error: unknown } {
  const int = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN);
  const limit = params.limit == null ? null : int(params.limit);
  const skip = params.skip == null ? 0 : int(params.skip);
  if (limit != null && !(Number.isInteger(limit) && limit >= 1 && limit <= LIST_LIMIT_MAX)) {
    return { ok: false, error: errors.invalidParametersFormat('`limit` must be an integer from 1 to ' + LIST_LIMIT_MAX + '.', { limit: params.limit }) };
  }
  if (!(Number.isInteger(skip) && skip >= 0)) return { ok: false, error: errors.invalidParametersFormat('`skip` must be an integer, 0 or more.', { skip: params.skip }) };
  return { ok: true, limit, skip };
}

function unknownParams (params: Record<string, unknown>, known: readonly string[]) {
  const extra = Object.keys(params).filter((k) => !known.includes(k));
  return extra.length > 0 ? errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra }) : null;
}

/** The key material of an inline key set, as `show` prints it: per key, its id, type, curve, algorithm and RFC 7638 thumbprint. */
function keysView (jwks: unknown): unknown {
  const keys = (jwks as { keys?: unknown })?.keys;
  if (!Array.isArray(keys)) return jwks;
  return {
    keys: keys.map((k: Record<string, unknown> | null) => {
      let thumbprint: string;
      try {
        thumbprint = computeThumbprint(validatePublicJwk(k));
      } catch {
        thumbprint = '(unrecognized key)';
      }
      return {
        ...(k?.kid != null ? { kid: k.kid } : {}),
        ...(typeof k?.kty === 'string' ? { kty: k.kty } : {}),
        ...(typeof k?.crv === 'string' ? { crv: k.crv } : {}),
        ...(typeof k?.alg === 'string' ? { alg: k.alg } : {}),
        thumbprint
      };
    })
  };
}

/** A capability URL without its token (the userinfo), which grants access by itself. */
function maskedCapabilityUrl (url: unknown): unknown {
  if (typeof url !== 'string') return url;
  try {
    const u = new URL(url);
    if (u.username === '' && u.password === '') return url;
    u.username = '(set)';
    u.password = '';
    return u.toString();
  } catch {
    return '(set)';
  }
}

/** The client row as answered: no secret hash (said set), keys by thumbprint, capability tokens masked. */
export function clientRowView (client: OAuthClient): Record<string, unknown> {
  const view: Record<string, unknown> = { ...client };
  // A legacy row's account username (rows now name the account by id).
  delete view.accountUsername;
  if (client.clientSecretHash != null) view.clientSecretHash = '(set)';
  if (client.previousSecretHash != null) view.previousSecretHash = '(set)';
  if (client.jwks != null) view.jwks = keysView(client.jwks);
  if (client.cmcOffers != null && typeof client.cmcOffers === 'object') {
    view.cmcOffers = Object.fromEntries(Object.entries(client.cmcOffers).map(([name, offer]) =>
      [name, { ...(offer as object), capabilityUrl: maskedCapabilityUrl((offer as { capabilityUrl?: unknown })?.capabilityUrl) }]));
  }
  return view;
}

/** Each reviewed field a submission changes, as both rows are answered (`clientRowView`). */
export function submissionDiff (live: OAuthClient, candidate: OAuthClient, fields: readonly string[]): Record<string, { from: unknown; to: unknown }> {
  const a = clientRowView(live);
  const b = clientRowView(candidate);
  return Object.fromEntries(fields.map((f) => [f, { from: a[f] ?? null, to: b[f] ?? null }]));
}

function displayName (client: OAuthClient): unknown {
  return client.name ?? client.clientName ?? null;
}

/** The application's name as a notice says it (a plain text; a localized name: its English, else any). */
function noticeName (client: OAuthClient): string | null {
  const n = displayName(client);
  if (typeof n === 'string') return n;
  if (n != null && typeof n === 'object') {
    const texts = n as Record<string, unknown>;
    const v = texts.en ?? Object.values(texts).find((t) => typeof t === 'string');
    return typeof v === 'string' ? v : null;
  }
  return null;
}

/** The 421 of a submission act on a core that does not hold the owner's account. */
function notHomeCore (clientId: string): Error {
  return ownerNotHere('this application', { clientId });
}

const NOT_NOTIFIED: NoticeOutcome = Object.freeze({ event: false, mail: false });

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();
  const platform = (): PlatformDB => storages.platformDB as PlatformDB;

  /** The publisher rows read by one call, by owner id (a list reads each owner's row once). */
  type PublisherMemo = Map<string, Promise<PublisherRow | null>>;

  async function validationOf (client: OAuthClient, publishers?: PublisherMemo) {
    const owner = client.origin === 'developer' ? client.owner?.userId : undefined;
    if (publishers == null || typeof owner !== 'string') return await resolveClientValidation(platform(), config, client);
    let row = publishers.get(owner);
    if (row == null) {
      row = getPublisher(platform(), owner);
      publishers.set(owner, row);
    }
    return clientValidationLevel(client, await row, config);
  }

  async function reviewOf (client: OAuthClient, publishers?: PublisherMemo) {
    const stands = reviewStands(client);
    return {
      validation: await validationOf(client, publishers),
      digest: validationDigest(client),
      reviewStands: stands,
      inQueue: inReviewQueue(client, stands)
    };
  }

  async function clientAnswer (client: OAuthClient) {
    return { client: clientRowView(client), ...(await reviewOf(client)) };
  }

  /** The client when the caller's grants holding `permission` reach it, else null. */
  async function reachableClient (context: OauthContext, clientId: unknown, permission: AdminPermission): Promise<OAuthClient | null> {
    if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > CLIENT_ID_MAX_LENGTH) return null;
    const client = await getClient(platform(), clientId);
    if (client == null) return null;
    return coversRegions(reviewScopes(context.adminSubject, permission), client.regions, config) ? client : null;
  }

  /** The draft event of a submission, read in the owner's account on this core (null: absent; a storage error goes through). */
  async function readDraft (ownerId: string, eventId: string): Promise<DraftEvent | null> {
    const mall = await getMall();
    return (await mall.events.getOne(ownerId, eventId)) ?? null;
  }

  /** The audiences of a list the platform no longer offers to developers' clients. */
  const outsideAudiences = (audiences: unknown) => audiencesOutsideBound(config, audiences);

  function reasonParam (params: Record<string, unknown>, required: boolean) {
    if (params.reason == null && !required) return { ok: true as const, reason: null };
    const problem = reviewReasonProblem(params.reason);
    if (problem != null) return { ok: false as const, error: errors.invalidParametersFormat('`reason` ' + problem + '.', { reason: params.reason }) };
    return { ok: true as const, reason: params.reason as string };
  }

  function reviewError (err: unknown, clientId: string) {
    if (err instanceof APIError) return err;
    // The row kept changing under the compare-and-set: nothing written, a retry is correct.
    if (err instanceof ConcurrentUpdateError) {
      return new APIError('concurrent-update', 'The client changed while this request ran: read it again.', { httpStatus: 409, data: { clientId } });
    }
    if (!(err instanceof ClientReviewError)) throw err;
    switch (err.code) {
      case 'unknown-client': return errors.unknownResource('oauth client', clientId);
      // Not the current digest: the reviewer reads the client again, so what is approved is what was read.
      case 'stale-digest': return errors.staleResource('oauth client', { clientId });
      case 'digest-required': return errors.invalidParametersFormat('`digest` (the review digest shown for the client) is required.', { clientId });
      // `no-submission`: withdrawn or decided since the reviewer read it, the same event as a stale digest.
      case 'submission-changed':
      case 'submission-gone':
      case 'no-submission':
        return new APIError(err.code, 'The client "' + clientId + '" ' + err.message + '.', { httpStatus: 409, data: { clientId } });
      case 'invalid-submission':
        return new APIError(err.code, 'The client "' + clientId + '" ' + err.message + '.', { httpStatus: 400, data: { clientId, ...err.data } });
      default: return errors.invalidOperation('The client "' + clientId + '" ' + err.message + '.', { clientId, ...err.data });
    }
  }

  /** The notice of a decision about a developer's client, on its owner's home core (nothing elsewhere). */
  async function noticeClient (act: string, outcome: ReviewOutcome, reason: string | null, level: string, applied: boolean): Promise<NoticeOutcome> {
    const client = outcome.client;
    if (!outcome.changed || client.origin !== 'developer') return NOT_NOTIFIED;
    return noticeDecision(config, client.owner?.userId, {
      subject: 'app',
      act,
      clientId: client.clientId,
      appName: noticeName(client),
      status: client.status ?? 'active',
      level,
      reason,
      ...(applied ? { applied: true } : {})
    });
  }

  /**
   * What the trails record of a client act, then the notice left in the
   * owner's account (the records are set first: a slow mail never leaves a
   * decision unrecorded); the notice.
   */
  async function recordClientAct (context: OauthContext, act: string, outcome: ReviewOutcome, reason: string | null,
    extra: Record<string, unknown> = {}): Promise<NoticeOutcome> {
    const levelBefore = (await resolveClientValidation(platform(), config, outcome.before)).level;
    const levelAfter = (await resolveClientValidation(platform(), config, outcome.client)).level;
    const diff: Record<string, unknown> = {
      from: { status: outcome.before.status ?? 'active', level: levelBefore },
      to: { status: outcome.client.status ?? 'active', level: levelAfter },
      reason: reason ?? act,
      changed: outcome.changed,
      ...extra
    };
    const target = { clientId: outcome.client.clientId };
    setAuditDetails(context, { target, diff: { ...diff, notified: NOT_NOTIFIED } });
    const owner = outcome.client.origin === 'developer' ? outcome.client.owner?.userId : undefined;
    if (outcome.changed && owner != null) {
      // The owner's trail: the act and the reason addressed to it, never who reviewed.
      await auditAdminAct(owner, 'oauth.client.reviewed', {
        clientId: outcome.client.clientId,
        act,
        by: REVIEWED_BY,
        from: diff.from,
        to: diff.to,
        reason: diff.reason,
        changed: true,
        ...(extra.fields != null ? { fields: extra.fields } : {}),
        ...(extra.applied === true ? { applied: true } : {})
      });
    }
    const notified = await noticeClient(act, outcome, reason, levelAfter, extra.applied === true);
    setAuditDetails(context, { target, diff: { ...diff, notified } });
    return notified;
  }

  // --- Clients --- //

  systemAPI.register('system.oauthClients.list',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      const bad = unknownParams(params, ['queue', 'pending', 'origin', 'status', 'level', 'region', 'owner', 'limit', 'skip']);
      if (bad != null) return bad;
      const page = pageOf(params);
      if (!page.ok) return page.error;
      const { queue, origin, status, level, region, owner } = params;
      if (queue != null && !BOOLEANS.includes(queue)) return errors.invalidParametersFormat('`queue` must be true or false.', { queue });
      if (params.pending != null && !BOOLEANS.includes(params.pending)) {
        return errors.invalidParametersFormat('`pending` must be true or false.', { pending: params.pending });
      }
      if (origin != null && !ORIGINS.includes(origin as string)) return errors.invalidParametersFormat('`origin` must be one of: ' + ORIGINS.join(', ') + '.', { origin });
      if (status != null && !STATUSES.includes(status as string)) return errors.invalidParametersFormat('`status` must be one of: ' + STATUSES.join(', ') + '.', { status });
      if (level != null && !(VALIDATION_LEVELS as readonly unknown[]).includes(level)) {
        return errors.invalidParametersFormat('`level` must be one of: ' + VALIDATION_LEVELS.join(', ') + '.', { level });
      }
      if (region != null && !(typeof region === 'string' && (region === NO_REGION || REGION_KEY_RE.test(region)))) {
        return errors.invalidParametersFormat('`region` must be a region key, or `-` for the clients listing no region.', { region });
      }
      if (owner != null && publisherIdProblem(owner) != null) {
        return errors.invalidParametersFormat('`owner` must be an account id.', { owner });
      }
      const onlyQueue = queue === true || queue === 'true';
      const pendingFilter = params.pending == null ? null : params.pending === true || params.pending === 'true';
      const scopes = reviewScopes(context.adminSubject, 'oauthClients:read');
      const clients = [];
      // Every row the filters keep, counted after the region rule only: a
      // row out of the caller's reach is never counted, as it is never listed.
      let total = 0;
      // Every row in one read (an unreadable one is skipped), each owner's publisher row read once.
      const publishers: PublisherMemo = new Map();
      for (const c of await listClients(platform())) {
        if (!coversRegions(scopes, c.regions, config)) continue;
        if (origin != null && (c.origin ?? 'operator') !== origin) continue;
        if (status != null && (c.status ?? 'active') !== status) continue;
        if (pendingFilter != null && (c.pending != null) !== pendingFilter) continue;
        if (owner != null && c.owner?.userId !== owner) continue;
        if (region != null) {
          const listed = Array.isArray(c.regions) ? c.regions : [];
          if (region === NO_REGION ? listed.length > 0 : !listed.includes(region as string)) continue;
        }
        // The review (its level, the queue) only when a filter needs it, else for the rows answered.
        let review = onlyQueue || level != null ? await reviewOf(c, publishers) : null;
        if (review != null && onlyQueue && !review.inQueue) continue;
        if (review != null && level != null && review.validation.level !== level) continue;
        total++;
        if (total <= page.skip || (page.limit != null && clients.length >= page.limit)) continue;
        review ??= await reviewOf(c, publishers);
        clients.push({
          clientId: c.clientId,
          kind: c.kind ?? 'app-account',
          origin: c.origin ?? 'operator',
          // A metadata-document client: its id on the wire (the `clientId` here is its row key, the one the routes take).
          ...(c.origin === 'metadata-document' && typeof c.metadataUrl === 'string' ? { metadataUrl: c.metadataUrl } : {}),
          ...(c.owner != null ? { owner: c.owner } : {}),
          name: displayName(c),
          status: c.status ?? 'active',
          ...(Array.isArray(c.regions) && c.regions.length > 0 ? { regions: c.regions } : {}),
          // A submission waiting: what it is (its content is read on the owner's home core).
          ...(c.pending != null ? { pending: { digest: c.pending.digest, submittedAt: c.pending.submittedAt, by: c.pending.by } } : {}),
          updatedAt: c.updatedAt,
          ...review
        });
      }
      result.clients = clients;
      result.total = total;
    }));

  systemAPI.register('system.oauthClients.get',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      const client = await reachableClient(context, params.clientId, 'oauthClients:read');
      if (client == null) return errors.unknownResource('oauth client', params.clientId as string);
      Object.assign(result, await clientAnswer(client));
    }));

  /** What an act ran: the outcome, what its records add (`extra`), what its answer adds (`answer`). */
  type ClientActOutcome = ReviewOutcome & { extra?: Record<string, unknown>; answer?: Record<string, unknown> };
  type ClientActRun = (clientId: string, opts: { by: string; note: string | null; allow: (row: OAuthClient) => boolean },
    params: Record<string, unknown>, reached: OAuthClient) => Promise<ClientActOutcome>;

  /**
   * A review act on a client: params checked, the row reached by region, the
   * reviewer's separation from the owner checked (unless `separation` is
   * false: `suspend`), the act done under the same region check, recorded
   * (and noticed to the owner).
   */
  function clientAct (act: string, known: string[], reasonRequired: boolean, run: ClientActRun, separation = true) {
    return wrap(async (context: OauthContext, params, result: ResultBag) => {
      const bad = unknownParams(params, ['clientId', 'reason', ...known]);
      if (bad != null) return bad;
      const clientId = params.clientId as string;
      // A refused act is recorded with what it was on too.
      if (typeof clientId === 'string' && clientId.length <= CLIENT_ID_MAX_LENGTH) setAuditDetails(context, { target: { clientId } });
      // Out of reach answers as missing, before any parameter is judged.
      const reached = await reachableClient(context, clientId, 'oauthClients:review');
      if (reached == null) return errors.unknownResource('oauth client', clientId);
      if (separation) {
        const owner = reached.owner?.userId;
        // A developer's client always names its owner: one that does not is never cleared for a session.
        const verdict: ReviewConflict = reached.origin === 'developer' && (typeof owner !== 'string' || owner === '') && context.adminSubject?.kind === 'session'
          ? { verdict: 'conflict', reason: 'delegation-unverified' }
          : await reviewConflictOf(context.adminSubject, owner);
        const refusal = conflictRefusal(verdict, 'this application', { clientId });
        if (refusal != null) {
          setAuditDetails(context, { target: { clientId, conflict: conflictLabel(verdict) } });
          return refusal;
        }
      }
      const reason = reasonParam(params, reasonRequired);
      if (!reason.ok) return reason.error;
      if (params.digest != null && typeof params.digest !== 'string') {
        return errors.invalidParametersFormat('`digest` must be the review digest shown (a string).', { clientId });
      }
      const scopes = reviewScopes(context.adminSubject, 'oauthClients:review');
      let outcome: ClientActOutcome;
      try {
        outcome = await run(clientId, {
          by: actorOf(context.adminSubject),
          note: reason.reason,
          // The row is judged again as the act reads it.
          allow: (row) => coversRegions(scopes, row.regions, config)
        }, params, reached);
      } catch (err) {
        return reviewError(err, clientId);
      }
      const notified = await recordClientAct(context, act, outcome, reason.reason, {
        ...(typeof params.digest === 'string' ? { digest: params.digest } : {}),
        ...(outcome.extra ?? {})
      });
      Object.assign(result, await clientAnswer(outcome.client), outcome.answer ?? {}, { changed: outcome.changed, notified });
    });
  }

  systemAPI.register('system.oauthClients.approve',
    auditAs('subject'),
    clientAct('approve', ['digest'], false, (clientId, opts, params) =>
      approveClient(platform(), clientId, { ...opts, digest: params.digest as string | undefined, approveChanges: true })),
    inActorTrail());

  systemAPI.register('system.oauthClients.unvalidate',
    auditAs('subject'),
    clientAct('unvalidate', [], true, (clientId, opts) => withdrawReview(platform(), clientId, opts)),
    inActorTrail());

  systemAPI.register('system.oauthClients.suspend',
    auditAs('subject'),
    // Open to a reviewer of the owner's side: it only stops the client (lifting it is `resume`, refused to it).
    clientAct('suspend', [], true, (clientId, opts) => setClientStatus(platform(), clientId, { ...opts, status: 'suspended' }), false),
    inActorTrail());

  systemAPI.register('system.oauthClients.resume',
    auditAs('subject'),
    clientAct('resume', [], false, (clientId, opts) => setClientStatus(platform(), clientId, { ...opts, status: 'active' })),
    inActorTrail());

  // --- Submissions --- //

  /** The submission of a reached client, read on the owner's home core (an error to answer otherwise). */
  async function submissionOf (client: OAuthClient): Promise<{ ok: true; submission: Submission } | { ok: false; error: unknown }> {
    if (client.origin !== 'developer' || client.pending == null) {
      return { ok: false, error: errors.unknownResource('submission', client.clientId) };
    }
    const owner = client.owner?.userId;
    if ((await localUsernameOf(owner)) == null) return { ok: false, error: notHomeCore(client.clientId) };
    const draft = await readDraft(owner as string, client.pending.eventId);
    try {
      return { ok: true, submission: readSubmission(client, draft, Date.now(), { outsideAudiences }) };
    } catch (err) {
      return { ok: false, error: reviewError(err, client.clientId) };
    }
  }

  systemAPI.register('system.oauthClients.getSubmission',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      // A read of the owner's account (its draft event): recorded, with what it was on.
      if (typeof params.clientId === 'string' && params.clientId.length <= CLIENT_ID_MAX_LENGTH) {
        setAuditDetails(context, { target: { clientId: params.clientId } });
      }
      const client = await reachableClient(context, params.clientId, 'oauthClients:read');
      if (client == null) return errors.unknownResource('oauth client', params.clientId as string);
      if (client.pending != null) setAuditDetails(context, { target: { clientId: client.clientId, draftEventId: client.pending.eventId } });
      const read = await submissionOf(client);
      if (!read.ok) return read.error;
      const s = read.submission;
      Object.assign(result, await clientAnswer(client));
      result.submission = {
        pending: s.pending,
        // The digest of the draft as read: the one to approve is `pending.digest`, possible
        // only while it matches and the event is the version submitted.
        digest: s.digest,
        matches: s.matches,
        changedSinceSubmit: s.changedSinceSubmit,
        applied: s.applied,
        fields: s.fields,
        // Audiences no longer offered to developers' clients: an approval is refused.
        audiencesOutsideBound: s.audiencesOutsideBound,
        diff: submissionDiff(client, s.candidate, s.fields),
        candidate: clientRowView(s.candidate)
      };
    }));

  systemAPI.register('system.oauthClients.approveSubmission',
    auditAs('subject'),
    clientAct('approveSubmission', ['digest'], false, async (clientId, opts, params, reached) => {
      if (reached.origin !== 'developer' || reached.pending == null) {
        throw new ClientReviewError(reached.origin !== 'developer' ? 'not-applicable' : 'no-submission',
          reached.origin !== 'developer' ? 'is not a developer\'s client: it has no submission' : 'has no submission waiting for a reviewer', { clientId });
      }
      const owner = reached.owner?.userId;
      // The draft is in the owner's account: only its home core reads it.
      if ((await localUsernameOf(owner)) == null) throw notHomeCore(clientId);
      const draft = await readDraft(owner as string, reached.pending.eventId);
      const outcome = await approveSubmission(platform(), clientId, { ...opts, digest: params.digest as string | undefined, draft, outsideAudiences });
      // The submission approved: the one the act read under its compare-and-set.
      const pending = outcome.before.pending ?? reached.pending;
      const fields = outcome.client.statusLog?.at(-1)?.fields;
      return {
        ...outcome,
        extra: {
          submission: { eventId: pending.eventId, submittedAt: pending.submittedAt, submittedBy: pending.by },
          ...(Array.isArray(fields) ? { fields } : {})
        }
      };
    }),
    inActorTrail());

  systemAPI.register('system.oauthClients.rejectSubmission',
    auditAs('subject'),
    clientAct('rejectSubmission', ['digest'], true, async (clientId, opts, params) => {
      const outcome = await rejectSubmission(platform(), clientId, { ...opts, digest: params.digest as string | undefined });
      // The submission rejected: the one the act read under its compare-and-set.
      const pending = outcome.before.pending;
      // Its content was applied at submit (no standing review): it stays live, suspending stops it.
      const applied = pending != null && validationDigest(outcome.before) === pending.digest;
      return {
        ...outcome,
        extra: {
          ...(pending != null ? { submission: { eventId: pending.eventId, submittedAt: pending.submittedAt, submittedBy: pending.by } } : {}),
          applied
        },
        answer: { applied }
      };
    }),
    inActorTrail());

  // --- Publishers --- //

  function publisherView (userId: string, row: PublisherRecord, withLog: boolean) {
    const { statusLog, ...rest } = row;
    return { userId, ...rest, ...(withLog ? { statusLog: statusLog ?? [] } : {}) };
  }

  /**
   * Whether the account entered the developer space itself: its publisher row
   * (as before the decision) records developer terms accepted or a request of
   * its own, or it holds a developer client. A decision about any other
   * account is recorded, and nothing is written in it nor mailed to it.
   */
  async function enteredDeveloperSpace (userId: string, before: PublisherRecord | null): Promise<boolean> {
    if (before?.agreement != null) return true;
    if ((before?.statusLog ?? []).some((e) => e?.reason === 'request')) return true;
    return (await indexedClientIds({ platform: platform() }, userId)).length > 0;
  }

  systemAPI.register('system.publishers.list',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      const bad = unknownParams(params, ['status', 'limit', 'skip']);
      if (bad != null) return bad;
      const page = pageOf(params);
      if (!page.ok) return page.error;
      if (params.status != null && !PUBLISHER_STATUSES.includes(params.status as string)) {
        return errors.invalidParametersFormat('`status` must be one of: ' + PUBLISHER_STATUSES.join(', ') + '.', { status: params.status });
      }
      const scopes = reviewScopes(context.adminSubject, 'publishers:read');
      const entries: Array<{ userId: string; view: Record<string, unknown> }> = (await listPublishers(platform()))
        .filter(({ row }) => coversRegions(scopes, row.regions, config) && (params.status == null || row.status === params.status))
        .map(({ userId, row }) => ({ userId, view: publisherView(userId, row, false) }));
      // A stored row that cannot be read: listed (no content) to a reader at
      // scope platform, the only one who may replace it.
      if (params.status == null && coversRegions(scopes, null, config)) {
        for (const userId of await listUnreadablePublishers(platform())) entries.push({ userId, view: { userId, unreadable: true } });
        entries.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
      }
      result.publishers = entries
        .slice(page.skip, page.limit == null ? undefined : page.skip + page.limit)
        .map((e) => e.view);
      // Every row the filters keep, after the region rule, before the page.
      result.total = entries.length;
    }));

  systemAPI.register('system.publishers.get',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      const userId = params.userId as string;
      const scopes = reviewScopes(context.adminSubject, 'publishers:read');
      if (publisherIdProblem(userId) != null) return errors.unknownResource('publisher', userId);
      const row = await readPublisher(platform(), userId);
      if (row == null) {
        // A stored row that cannot be read: said so (no content) to a reader at
        // scope platform, the only one who may replace it (`replaceUnreadable`).
        const raw = await platform().getPlatformKv(PREFIX_PUBLISHER + userId);
        if (raw != null && coversRegions(scopes, null, config)) {
          result.publisher = { userId, unreadable: true };
          return;
        }
        return errors.unknownResource('publisher', userId);
      }
      if (!coversRegions(scopes, row.regions, config)) return errors.unknownResource('publisher', userId);
      result.publisher = publisherView(userId, row, true);
    }));

  systemAPI.register('system.publishers.set',
    auditAs('subject'),
    wrap(async (context: OauthContext, params, result: ResultBag) => {
      const bad = unknownParams(params, ['userId', 'status', 'displayName', 'regions', 'reason', 'ifUpdatedAt', 'replaceUnreadable']);
      if (bad != null) return bad;
      const userId = params.userId as string;
      const idProblem = publisherIdProblem(userId);
      if (idProblem != null) return errors.invalidParametersFormat('The publisher id (an account id) ' + idProblem + '.', { userId });
      setAuditDetails(context, { target: { publisherUserId: userId } });
      const scopes = reviewScopes(context.adminSubject, 'publishers:review');
      // A stored row: its regions must be in reach. No row yet (or an
      // unreadable one): scope platform only. A publisher decision counts
      // for every client of the account on every core, so a reviewer scoped
      // to a region decides only rows a platform reviewer assigned to it.
      // Out of reach answers as missing, before any parameter is judged.
      const allow = (row: PublisherRecord | null) => coversRegions(scopes, row?.regions ?? null, config);
      if (!allow(await readPublisher(platform(), userId))) return errors.unknownResource('publisher', userId);
      const verdict = await reviewConflictOf(context.adminSubject, userId);
      const refusal = conflictRefusal(verdict, 'the publisher row', { publisherUserId: userId });
      if (refusal != null) {
        setAuditDetails(context, { target: { publisherUserId: userId, conflict: conflictLabel(verdict) } });
        return refusal;
      }
      if (!PUBLISHER_STATUSES.includes(params.status as string)) {
        return errors.invalidParametersFormat('`status` must be one of: ' + PUBLISHER_STATUSES.join(', ') + '.', { status: params.status });
      }
      if (params.regions !== undefined) {
        if (params.regions !== null) {
          const problem = publisherRegionsProblem(params.regions);
          if (problem != null) return errors.invalidParametersFormat('`regions` ' + problem + '.', { regions: params.regions });
        }
        // The regions it is left in must be in reach too (null: every region, scope platform).
        if (!coversRegions(scopes, params.regions as string[] | null, config)) {
          return errors.invalidParametersFormat('`regions`: a decision may only leave the publisher in regions the reviewer covers.', { regions: params.regions });
        }
      }
      const reason = reasonParam(params, true);
      if (!reason.ok) return reason.error;
      if (params.ifUpdatedAt !== undefined && !Number.isFinite(params.ifUpdatedAt)) {
        return errors.invalidParametersFormat('`ifUpdatedAt` must be the `updatedAt` of the publisher row read.', { ifUpdatedAt: params.ifUpdatedAt });
      }
      if (params.replaceUnreadable !== undefined && typeof params.replaceUnreadable !== 'boolean') {
        return errors.invalidParametersFormat('`replaceUnreadable` must be true or false.', { replaceUnreadable: params.replaceUnreadable });
      }
      let decided: Awaited<ReturnType<typeof decidePublisher>>;
      try {
        decided = await decidePublisher(platform(), userId, {
          status: params.status as string,
          displayName: params.displayName as string | null | undefined,
          regions: params.regions as string[] | null | undefined,
          reason: reason.reason as string,
          by: actorOf(context.adminSubject),
          ...(params.ifUpdatedAt !== undefined ? { ifUpdatedAt: params.ifUpdatedAt as number } : {}),
          ...(params.replaceUnreadable === true ? { replaceUnreadable: true } : {}),
          allow
        });
      } catch (err) {
        if (err instanceof ConcurrentUpdateError) {
          return new APIError('concurrent-update', 'The publisher row changed while this request ran: read it again.', { httpStatus: 409, data: { userId } });
        }
        if (!(err instanceof PublisherDecisionError)) throw err;
        if (err.code === 'unknown-publisher') return errors.unknownResource('publisher', userId);
        if (err.code === 'changed') return errors.staleResource('publisher', { userId, reason: err.message });
        if (err.code === 'unreadable') return errors.invalidOperation('The publisher row of "' + userId + '": ' + err.message + '.', { userId, unreadable: true });
        return errors.invalidParametersFormat(err.message + '.', { userId });
      }
      // The name the decision leaves (the account writes the name it asks
      // for, so the trail says which name a validation covered).
      const named = (row: PublisherRecord | null) => ({ status: row?.status ?? 'absent', ...(row?.displayName != null ? { displayName: row.displayName } : {}) });
      const diff = { from: named(decided.before), to: named(decided.row), reason: reason.reason };
      // Recorded first: a slow mail never leaves the decision unrecorded.
      setAuditDetails(context, { target: { publisherUserId: userId }, diff: { ...diff, notified: NOT_NOTIFIED } });
      // The publisher's trail: the decision and its reason, never who decided.
      await auditAdminAct(userId, 'oauth.publisher.reviewed', { publisherUserId: userId, by: REVIEWED_BY, ...diff });
      // A change of status is a decision the account hears about (on its home
      // core), when the account entered the developer space itself.
      const notified = decided.before?.status === decided.row.status || !(await enteredDeveloperSpace(userId, decided.before))
        ? NOT_NOTIFIED
        : await noticeDecision(config, userId, { subject: 'publisher', act: 'decide', status: decided.row.status, reason: reason.reason });
      setAuditDetails(context, { target: { publisherUserId: userId }, diff: { ...diff, notified } });
      result.publisher = publisherView(userId, decided.row, true);
      result.notified = notified;
    }),
    inActorTrail());
}
