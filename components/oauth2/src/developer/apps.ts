/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The developer API: the OAuth applications an account registers (mode
 * `delegated`), as `registry` clients of origin `developer` owned by the
 * account (`owner.userId`). Called by the account API methods of the
 * api-server (`methods/oauthApps.ts`), on the account's home core, with the
 * account's personal token or a delegate's token (the methods check that).
 *
 *   list / get       the account's clients, without any secret hash
 *   create           a new client, written at once (its level then follows the publisher row)
 *   submit           a draft event of the app's stream, read on this core and applied or held for review
 *   withdraw         takes the review request (`pending`) back
 *   delete           the client and its grants' tokens, everywhere (revoke tombstone)
 *   rotateSecret     a new secret, answered once
 *   setTesters       the usernames allowed to consent under a `testers` policy
 *
 * Where things live:
 *
 * | Key                                 | Holds                                            |
 * |-------------------------------------|--------------------------------------------------|
 * | `oauth-client/<clientId>`           | the client row (existing family)                 |
 * | `oauth-dev-app/<userId>/<clientId>` | the account's index of its clients `{ createdAt }` |
 * | `oauth-dev-creations/<userId>`      | windowed counter of creations (one day)          |
 * | `oauth-dev-rotations/<clientId>`    | windowed counter of secret rotations (one day)   |
 * | `oauth-dev-requests/<userId>`       | windowed counter of publisher requests (one day) |
 *
 * A deleted client leaves a revoke tombstone (read by every core's revoke
 * cache), as an operator's revoke does: their
 * number grows with the deletions (at most `creationsPerDay` a day per
 * account).
 *
 * Drafts, tester proposals and thread messages are plain events of the app's
 * stream in the owner's account (`appStreamId`), written by the team with the
 * events API; the server reads a draft only when the owner or a delegate
 * submits it. No secret is ever written there: the secret is answered once
 * and only its hash is stored, on the row.
 */

import crypto from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient, ClientPending } from '../storage.ts';
import { getClient, deleteClient } from '../storage.ts';
import { checkedClientRow, testersProblem, changedVettedFields, MAX_TESTERS, MAX_STATUS_LOG } from '../clientRegistry.ts';
import {
  readPublisher, resolveClientValidation, validationDigest, reviewStands, releaseLevelGrants,
  clientRegistrationSettings, VALIDATION_DIGEST_VERSION
} from '../clientValidation.ts';
import type { PublisherRecord, ClientValidation } from '../clientValidation.ts';
import { mintSecret, MAX_PREVIOUS_SECRET_WINDOW_MS } from '../clientSecret.ts';
import { checkMaxSet, canonicalJson } from '../scopeGrammar.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { parseRegistration, applyRegistration, REGISTRATION_FIELDS } from './registration.ts';
import { developerTerms, developerLimits, audiencesOutsideBound } from './config.ts';
import { DeveloperError } from './errors.ts';

type ConfigReader = { get: (key: string) => unknown };

export const PREFIX_CLIENT = 'oauth-client/';
export const PREFIX_APP_INDEX = 'oauth-dev-app/';
export const PREFIX_CREATIONS = 'oauth-dev-creations/';
export const PREFIX_ROTATIONS = 'oauth-dev-rotations/';
export const PREFIX_REQUESTS = 'oauth-dev-requests/';
/** Secret rotations a day, per client. */
export const MAX_ROTATIONS_PER_DAY = 10;
/** Publisher requests that change the row, a day, per account. */
export const MAX_PUBLISHER_REQUESTS_PER_DAY = 10;
/** How many `developer-submit` entries a client trail keeps (past that, the oldest of them goes, not another entry). */
export const MAX_SUBMIT_LOG_ENTRIES = 10;
export const DAY_MS = 24 * 3600 * 1000;
/** An index entry whose row never came (or is gone) is dropped once this old. */
const STALE_INDEX_MS = 60 * 1000;

/** The app id under which the portal keeps the app streams (`:_cmc:apps:<this>:<clientId>`). */
export const PORTAL_APP_ID = 'pryv-platform-portal';
/** The event type of a draft registration on an app's stream. */
export const DRAFT_EVENT_TYPE = 'oauth-app/draft';

/** The stream of an app in its owner's account: its team's drafts, tester proposals and thread. */
export function appStreamId (clientId: string): string {
  return ':_cmc:apps:' + PORTAL_APP_ID + ':' + clientId;
}

/**
 * Who acts: the account (its id and username), and the delegate when a
 * delegate's token is used (`relId`: the delegation relationship's id, from
 * the token's forge-protected marker).
 */
export type DeveloperActor = {
  userId: string;
  username: string;
  delegate?: { relId?: string; username: string; hostSlug?: string } | null;
};

/**
 * How the act is recorded in `by` (a statusLog entry, `pending.by`,
 * `registeredBy`, a publisher trail entry): the account id, or
 * `delegate:<relId>` for a delegate. These rows are in the platform store,
 * replicated on every core and shown to reviewers: they name no username
 * (a name changes meaning with a rename or a reuse; the relationship's id
 * does not, and the account maps it to its delegate).
 */
export function actorTag (actor: DeveloperActor): string {
  if (actor.delegate != null) {
    const relId = actor.delegate.relId;
    return typeof relId === 'string' && relId.length > 0 ? ('delegate:' + relId).slice(0, 128) : 'delegate';
  }
  return actor.userId;
}

export type DeveloperDeps = {
  platform: PlatformDB;
  config: ConfigReader;
  now?: () => number;
};

/** A draft event as the method layer reads it on this core. */
export type DraftEvent = { id: string; type?: string; streamIds?: string[]; content?: unknown; trashed?: boolean; deleted?: unknown; modified?: number };

function nowOf (deps: DeveloperDeps): number {
  return deps.now != null ? deps.now() : Date.now();
}

function store (deps: DeveloperDeps): AdminStore {
  return deps.platform as unknown as AdminStore;
}

// --- Gates --- //

/** Refused unless the registration mode in force is `delegated` (read at use). */
export function assertAvailable (config: ConfigReader): void {
  if (clientRegistrationSettings(config).mode !== 'delegated') {
    throw new DeveloperError('unavailable', 'Applications registered by accounts are not available on this platform ' +
      '(oauth.clientRegistration.mode is not delegated).');
  }
}

function assertNotSuspended (publisher: PublisherRecord | null): void {
  if (publisher?.status === 'suspended') {
    throw new DeveloperError('publisher-suspended', 'This publisher is suspended on this platform.');
  }
}

/** Refused when the platform sets developer terms and the publisher has not accepted their current version. */
export function assertTermsAccepted (config: ConfigReader, publisher: PublisherRecord | null): void {
  const terms = developerTerms(config);
  if (terms == null) return;
  if (publisher?.agreement?.version !== terms.version) {
    throw new DeveloperError('developer-terms-not-accepted', 'The developer terms of this platform (version ' + terms.version +
      ') must be accepted first (oauthPublisher.request).', { url: terms.url, version: terms.version });
  }
}

async function publisherOf (deps: DeveloperDeps, userId: string): Promise<PublisherRecord | null> {
  const raw = await deps.platform.getPlatformKv('dev-publisher/' + userId);
  const row = await readPublisher(deps.platform, userId);
  if (raw != null && row == null) {
    throw new DeveloperError('publisher-row-unreadable', 'The publisher row of this account cannot be read: a reviewer must set it again.');
  }
  return row;
}

// --- Reading --- //

function parseRow (raw: string | null): OAuthClient | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    return v != null && typeof v === 'object' && !Array.isArray(v) && typeof v.clientId === 'string' ? v as OAuthClient : null;
  } catch {
    return null;
  }
}

function owned (row: OAuthClient | null, userId: string): row is OAuthClient {
  return row != null && row.origin === 'developer' && row.owner?.userId === userId && row.kind === 'registry';
}

function unknownClient (clientId: unknown): DeveloperError {
  return new DeveloperError('unknown-client', 'No application ' + JSON.stringify(clientId) + ' of this account.');
}

async function ownedClient (deps: DeveloperDeps, userId: string, clientId: unknown): Promise<OAuthClient> {
  if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 64) throw unknownClient(clientId);
  const row = await getClient(deps.platform, clientId).catch(() => null);
  if (!owned(row, userId)) throw unknownClient(clientId);
  return row;
}

/** A client as its owner sees it: no secret hash, the trail without the reviewers' ids, its level now. */
export type AppView = Record<string, unknown> & { clientId: string; validation: ClientValidation };

export async function appView (deps: DeveloperDeps, row: OAuthClient): Promise<AppView> {
  const out: Record<string, unknown> = { clientId: row.clientId, kind: row.kind };
  for (const k of REGISTRATION_FIELDS) {
    if ((row as unknown as Record<string, unknown>)[k] != null) out[k] = (row as unknown as Record<string, unknown>)[k];
  }
  if (Array.isArray(row.regions)) out.regions = row.regions;
  out.status = row.status ?? 'active';
  out.statusLog = (Array.isArray(row.statusLog) ? row.statusLog : []).map((e) => {
    const { note, fields } = e as { note?: unknown; fields?: unknown };
    return {
      at: e.at,
      from: e.from,
      to: e.to,
      reason: e.reason,
      ...(typeof note === 'string' ? { note } : {}),
      ...(Array.isArray(fields) ? { fields } : {}),
    };
  });
  out.testers = Array.isArray(row.testers) ? row.testers : [];
  if (row.pending != null) out.pending = row.pending;
  out.hasSecret = typeof row.clientSecretHash === 'string' && row.clientSecretHash.length > 0;
  if (typeof row.previousSecretExpiresAt === 'number' && row.previousSecretExpiresAt > nowOf(deps)) {
    out.previousSecretExpiresAt = row.previousSecretExpiresAt;
  }
  out.digest = validationDigest(row);
  out.reviewStands = reviewStands(row);
  out.validation = await resolveClientValidation(deps.platform, deps.config, row);
  out.appStreamId = appStreamId(row.clientId);
  if (row.registeredAt != null) out.registeredAt = row.registeredAt;
  out.updatedAt = row.updatedAt;
  return out as AppView;
}

/** The account's clients (from its index; an index entry whose row is gone or not its own is skipped). */
export async function listApps (deps: DeveloperDeps, actor: DeveloperActor): Promise<AppView[]> {
  assertAvailable(deps.config);
  const out: AppView[] = [];
  for (const clientId of await indexedClientIds(deps, actor.userId)) {
    const row = await getClient(deps.platform, clientId).catch(() => null);
    if (owned(row, actor.userId)) out.push(await appView(deps, row));
  }
  return out;
}

export async function getApp (deps: DeveloperDeps, actor: DeveloperActor, clientId: unknown): Promise<AppView> {
  assertAvailable(deps.config);
  return appView(deps, await ownedClient(deps, actor.userId, clientId));
}

/** The client ids of the account's index. */
export async function indexedClientIds (deps: { platform: PlatformDB }, userId: string): Promise<string[]> {
  const prefix = PREFIX_APP_INDEX + userId + '/';
  return (await deps.platform.listPlatformKvKeys(prefix)).map((k) => k.slice(prefix.length)).sort();
}

/**
 * The applications the account holds, for its limit: the index entries,
 * less (and removed) those whose row is absent and that are older than a
 * minute (a creation that stopped between the index write and the row
 * write, a deletion that stopped before the index delete). A younger entry
 * without a row is a creation in progress: it counts.
 */
async function heldClientCount (deps: DeveloperDeps, userId: string, now: number): Promise<number> {
  let count = 0;
  for (const clientId of await indexedClientIds(deps, userId)) {
    if (await deps.platform.getPlatformKv(PREFIX_CLIENT + clientId) != null) { count++; continue; }
    const key = PREFIX_APP_INDEX + userId + '/' + clientId;
    let createdAt = 0;
    try { createdAt = Number(JSON.parse((await deps.platform.getPlatformKv(key)) ?? '{}').createdAt) || 0; } catch { createdAt = 0; }
    if (now - createdAt < STALE_INDEX_MS) { count++; continue; }
    await deps.platform.deletePlatformKv(key).catch(() => {});
  }
  return count;
}

/** Refused (`code`) when the registration lists an audience the platform does not offer to developers' clients. */
function assertAudiencesAllowed (config: ConfigReader, audiences: unknown, code: 'invalid-registration' | 'invalid-draft'): void {
  const outside = audiencesOutsideBound(config, audiences);
  if (outside.length === 0) return;
  const problem = 'allowedAudiences: not an audience this platform offers to developers\' applications: ' + outside.join(', ') +
    ' (oauth.clientRegistration.audiences)';
  throw new DeveloperError(code, problem, { problems: [problem] });
}

/**
 * A client trail with one more entry of the developer's own acts: at most
 * MAX_SUBMIT_LOG_ENTRIES of them are kept (the oldest of them dropped, not
 * another entry); then a trail longer than MAX_STATUS_LOG drops its oldest
 * entries, whatever they are.
 */
function appendDeveloperEntry (log: OAuthClient['statusLog'], entry: NonNullable<OAuthClient['statusLog']>[number]): NonNullable<OAuthClient['statusLog']> {
  const all = [...(Array.isArray(log) ? log : []), entry];
  let drop = Math.max(0, all.filter((e) => e.reason === 'developer-submit').length - MAX_SUBMIT_LOG_ENTRIES);
  return all.filter((e) => {
    if (e.reason !== 'developer-submit' || drop === 0) return true;
    drop--;
    return false;
  }).slice(-MAX_STATUS_LOG);
}

// --- Checks on a row built from a registration --- //

/**
 * The row through the registration rules, and its scope through the installed
 * grammar. `stored`: the row a draft is applied over, if any.
 */
function checkRow (row: OAuthClient, now: number, code: 'invalid-registration' | 'invalid-draft', stored?: OAuthClient): OAuthClient {
  let checked: OAuthClient;
  try {
    checked = checkedClientRow(row, now, stored);
  } catch (err) {
    throw new DeveloperError(code, (err as Error).message, { problems: [(err as Error).message] });
  }
  // The scope is the client's maximum scope set in the grammar of the
  // installed extension. The probe's id names what the grammar reads, so the
  // grammar's memo never answers for another content.
  const probeId = 'developer-check-' + crypto.createHash('sha256')
    .update(canonicalJson({ ...checked, clientId: '', updatedAt: 0 })).digest('hex').slice(0, 32);
  const max = checkMaxSet({ ...checked, clientId: probeId });
  if (!max.ok) {
    throw new DeveloperError(code, 'scope: ' + max.description, { problems: ['scope: ' + max.description] });
  }
  return checked;
}

/**
 * The row a draft registration gives over the stored row, checked, and its
 * review digest: what `submit` writes or holds, and what a review of the
 * submission on the home core compares with `pending.digest` (the content of
 * the draft event read again). Throws `invalid-draft`.
 */
export function draftCandidate (stored: OAuthClient, draftContent: unknown, now: number = Date.now()): { row: OAuthClient; digest: string } {
  const registration = registrationOrThrow(draftContent, 'invalid-draft');
  const isSecretBasic = (r: { tokenEndpointAuthMethod?: unknown }) => r.tokenEndpointAuthMethod === 'client_secret_basic';
  if (isSecretBasic(stored) !== isSecretBasic(registration)) {
    throw new DeveloperError('invalid-draft', 'A draft may not switch the application to or from client_secret_basic: ' +
      'register another application for that.');
  }
  const row = checkRow(applyRegistration(stored, registration), now, 'invalid-draft', stored);
  return { row, digest: validationDigest(row) as string };
}

function registrationOrThrow (input: unknown, code: 'invalid-registration' | 'invalid-draft') {
  const { problems, registration } = parseRegistration(input);
  if (problems.length > 0) throw new DeveloperError(code, problems.join('; '), { problems });
  return registration;
}

// --- Create --- //

export type CreateOutcome = { app: AppView; clientSecret?: string };

/**
 * A new client for the account: refused while the publisher is suspended,
 * when `whoMayRegister` does not admit the account (`validatedPublishers`:
 * its publisher row must be validated), when the current developer terms are
 * not accepted, and past the limits (apps held, creations a day). The client is
 * written at once, status `active`, its regions those of the publisher row
 * (none: reviewed at scope platform). A `client_secret_basic` client gets a
 * secret, answered here once.
 */
export async function createApp (deps: DeveloperDeps, actor: DeveloperActor, input: unknown): Promise<CreateOutcome> {
  assertAvailable(deps.config);
  const publisher = await publisherOf(deps, actor.userId);
  assertNotSuspended(publisher);
  if (clientRegistrationSettings(deps.config).whoMayRegister === 'validatedPublishers' && publisher?.status !== 'validated') {
    throw new DeveloperError('publisher-not-validated', 'Only validated publishers register applications on this platform: ' +
      'ask for a publisher validation first (oauthPublisher.request).', { status: publisher?.status ?? 'none' });
  }
  assertTermsAccepted(deps.config, publisher);
  const registration = registrationOrThrow(input, 'invalid-registration');
  assertAudiencesAllowed(deps.config, registration.allowedAudiences, 'invalid-registration');
  const now = nowOf(deps);
  const clientId = 'dev-' + createId();
  const withSecret = registration.tokenEndpointAuthMethod === 'client_secret_basic';
  // The row is checked with a stand-in hash: the secret is minted (a
  // password-hashing slot) only once the limits let the creation through.
  const checked = checkRow({
    clientId,
    kind: 'registry',
    origin: 'developer',
    owner: { userId: actor.userId },
    ...registration,
    ...(Array.isArray(publisher?.regions) && publisher.regions.length > 0 ? { regions: [...publisher.regions] } : {}),
    status: 'active',
    registeredAt: now,
    registeredBy: actorTag(actor),
    ...(withSecret ? { clientSecretHash: 'not-minted-yet' } : {}),
    updatedAt: now,
  } as OAuthClient, now, 'invalid-registration');

  const limits = developerLimits(deps.config);
  // Reserve the index entry, then count (concurrent creations at the limit
  // may all be refused: the safe side).
  const indexKey = PREFIX_APP_INDEX + actor.userId + '/' + clientId;
  await deps.platform.setPlatformKv(indexKey, JSON.stringify({ createdAt: now }));
  let counted = false;
  let secret: Awaited<ReturnType<typeof mintSecret>> | null = null;
  let row: OAuthClient = checked;
  try {
    if (await heldClientCount(deps, actor.userId, now) > limits.appsPerAccount) {
      throw new DeveloperError('too-many-apps', `This account holds ${limits.appsPerAccount} applications, the most it may hold on this platform.`,
        { limit: limits.appsPerAccount });
    }
    const refusedUntil = await deps.platform.bumpWindowedCounter(PREFIX_CREATIONS + actor.userId, limits.creationsPerDay, DAY_MS, now);
    if (refusedUntil != null) {
      throw new DeveloperError('too-many-creations', `This account created ${limits.creationsPerDay} applications in a day, the most it may.`,
        { limit: limits.creationsPerDay, retryAfterSeconds: Math.max(1, Math.ceil((refusedUntil - now) / 1000)) });
    }
    counted = true;
    if (withSecret) secret = await mintSecret();
    if (secret != null) row = { ...checked, clientSecretHash: secret.hash };
    const written = await deps.platform.setPlatformKvIfAbsent(PREFIX_CLIENT + clientId, JSON.stringify(row));
    if (!written) throw new Error('createApp: the client id ' + clientId + ' is taken');
  } catch (err) {
    await deps.platform.deletePlatformKv(indexKey).catch(() => {});
    if (counted) await deps.platform.releaseWindowedCounter(PREFIX_CREATIONS + actor.userId).catch(() => {});
    throw err;
  }
  return { app: await appView(deps, row), ...(secret != null ? { clientSecret: secret.plaintext } : {}) };
}

// --- Submit --- //

export type SubmitParams = { clientId: unknown; draftEventId: unknown; draftModified?: unknown; requestReview?: unknown };
export type SubmitOutcome = { app: AppView; applied: boolean; pending: boolean };

/**
 * Submit a draft: the event `draftEventId` of the app's own stream, read on
 * this core (`readDraft`), validated as a registration, then:
 *
 * - the client's app review stands (App Validated): nothing applied, the
 *   row gets `pending` (the digest of the registration submitted); a second
 *   submit replaces it. Exception: a draft that leaves the review digest
 *   unchanged is applied at once, without a new `pending` (an earlier one is
 *   kept), unless the row is `suspended` or under `review`. `requestReview:
 *   false` is refused here.
 * - otherwise: the draft is applied to the row at once (status unchanged:
 *   no review hold) and `pending` set to the digest of the row as applied
 *   (the request for an app review), unless `requestReview: false`, which
 *   applies only (and drops any `pending`). A row `suspended` or under
 *   `review` is never changed: it only gets `pending` (`requestReview`
 *   is not read for it).
 *
 * `draftModified` (required) is the `modified` time of the draft event as
 * the submitter read it: a draft changed since (a team member may update it
 * with the events API at any time) is refused with `draft-changed`, so what
 * is applied is what the owner or delegate saw. A change applied to the row
 * gets a trail entry (`reason: developer-submit`, who, the vetted fields
 * changed).
 *
 * Never from a draft: the secret, `owner`, `origin`, `kind`, `regions`; a
 * draft may not switch the client to or from `client_secret_basic` (the
 * credential its holder keeps); its audiences must be offered by the
 * platform (`oauth.clientRegistration.audiences`). Refused while the
 * publisher is suspended or has not accepted the current developer terms.
 * A compare-and-set update.
 */
export async function submitApp (deps: DeveloperDeps, actor: DeveloperActor, params: SubmitParams,
  readDraft: (eventId: string) => Promise<DraftEvent | null>): Promise<SubmitOutcome> {
  assertAvailable(deps.config);
  const publisher = await publisherOf(deps, actor.userId);
  assertNotSuspended(publisher);
  assertTermsAccepted(deps.config, publisher);
  const live = await ownedClient(deps, actor.userId, params.clientId);
  if (params.requestReview != null && typeof params.requestReview !== 'boolean') {
    throw new DeveloperError('invalid-parameters', 'requestReview must be true or false');
  }
  const requestReview = params.requestReview !== false;
  if (typeof params.draftEventId !== 'string' || params.draftEventId.length === 0 || params.draftEventId.length > 128) {
    throw new DeveloperError('invalid-parameters', 'draftEventId must be the id of a draft event of the application\'s stream');
  }
  if (typeof params.draftModified !== 'number' || !Number.isFinite(params.draftModified)) {
    throw new DeveloperError('invalid-parameters', 'draftModified must be the `modified` time of the draft event as read ' +
      '(what is applied is what was read)');
  }
  const eventId = params.draftEventId;
  const event = await readDraft(eventId);
  const stream = appStreamId(live.clientId);
  if (event == null || event.trashed === true || event.deleted != null || !Array.isArray(event.streamIds) || !event.streamIds.includes(stream)) {
    throw new DeveloperError('unknown-draft', 'No draft ' + JSON.stringify(eventId) + ' on the stream of this application (' + stream + ').');
  }
  if (event.type !== DRAFT_EVENT_TYPE) {
    throw new DeveloperError('invalid-draft', 'A draft is an event of type ' + DRAFT_EVENT_TYPE + ' (got ' + JSON.stringify(event.type) + ').');
  }
  if (event.modified !== params.draftModified) {
    throw new DeveloperError('draft-changed', 'The draft changed since it was read (modified ' + JSON.stringify(event.modified ?? null) +
      '): read it again before submitting it.', { modified: event.modified ?? null });
  }
  const registration = registrationOrThrow(event.content, 'invalid-draft');
  assertAudiencesAllowed(deps.config, registration.allowedAudiences, 'invalid-draft');
  const now = nowOf(deps);
  const by = actorTag(actor);

  let outcome: { applied: boolean; pending: boolean } = { applied: false, pending: false };
  const done = await updatePlatformKv(store(deps), PREFIX_CLIENT + live.clientId, (raw) => {
    const stored = parseRow(raw);
    if (!owned(stored, actor.userId)) throw unknownClient(live.clientId);
    const { row: candidate, digest: candidateDigest } = draftCandidate(stored, event.content, now);
    // The event version submitted: an approval applies this one only (compared by equality).
    const pending = (digest: string): ClientPending => ({ digest, submittedAt: now, by, eventId, eventModified: event.modified as number });
    let next: OAuthClient;
    if (reviewStands(stored)) {
      if (!requestReview) {
        throw new DeveloperError('not-applicable', 'requestReview: false is for an application without a standing app review: ' +
          'a change to a validated application always waits for a reviewer.');
      }
      const app = stored.validation!.app!;
      const version = Number.isInteger(app.v) ? app.v as number : 1;
      // A row suspended or under review is never changed, even by a draft
      // the review digest does not see (`contacts`, `softwareId`).
      const held = stored.status === 'suspended' || stored.status === 'review';
      if (!held && validationDigest(candidate, version) === app.digest) {
        // Nothing the review covers changed: applied at once.
        next = candidate;
        outcome = { applied: true, pending: stored.pending != null };
      } else {
        next = { ...stored, pending: pending(candidateDigest) };
        outcome = { applied: false, pending: true };
      }
    } else if (stored.status === 'suspended' || stored.status === 'review') {
      next = { ...stored, pending: pending(candidateDigest) };
      outcome = { applied: false, pending: true };
    } else if (requestReview) {
      next = { ...candidate, pending: pending(candidateDigest) };
      outcome = { applied: true, pending: true };
    } else {
      const { pending: _dropped, ...rest } = candidate;
      next = rest as OAuthClient;
      outcome = { applied: true, pending: false };
    }
    if (outcome.applied) {
      // Who changed what the users of the client see (the status is unchanged).
      const status = stored.status ?? 'active';
      const fields = changedVettedFields(stored, next);
      next = {
        ...next,
        statusLog: appendDeveloperEntry(stored.statusLog,
          { at: now, by, from: status, to: status, reason: 'developer-submit', ...(fields.length > 0 ? { fields } : {}) }),
      };
    }
    const row = { ...next, updatedAt: now };
    return { next: JSON.stringify(row), result: row };
  });
  return { app: await appView(deps, done!.result), ...outcome };
}

// --- Withdraw, delete, rotate, testers --- //

/** Take the review request back: `pending` cleared, nothing else changed (none: nothing written). */
export async function withdrawApp (deps: DeveloperDeps, actor: DeveloperActor, clientId: unknown): Promise<{ app: AppView; withdrawn: boolean }> {
  assertAvailable(deps.config);
  const live = await ownedClient(deps, actor.userId, clientId);
  let withdrawn = false;
  const done = await updatePlatformKv(store(deps), PREFIX_CLIENT + live.clientId, (raw) => {
    const stored = parseRow(raw);
    if (!owned(stored, actor.userId)) throw unknownClient(live.clientId);
    if (stored.pending == null) { withdrawn = false; return { next: raw, result: stored }; }
    const { pending: _p, ...rest } = stored;
    withdrawn = true;
    const row = { ...rest, updatedAt: nowOf(deps) } as OAuthClient;
    return { next: JSON.stringify(row), result: row };
  });
  return { app: await appView(deps, done!.result), withdrawn };
}

/**
 * Delete a client: its row is removed and a revoke tombstone written, so
 * every code, refresh token and session issued for it is void on every core;
 * its accounts counted under `maxGrants` are released, its index entry
 * removed. The grants it holds on accounts stay as dead accesses until the
 * operator purges them (`bin/oauth-client.js purge-grants`), as for an
 * operator's revoke.
 */
export async function deleteApp (deps: DeveloperDeps, actor: DeveloperActor, clientId: unknown): Promise<{ clientId: string; deleted: true }> {
  assertAvailable(deps.config);
  const live = await ownedClient(deps, actor.userId, clientId);
  await removeDeveloperClient(deps, actor.userId, live.clientId);
  return { clientId: live.clientId, deleted: true };
}

/** Remove one client of an account (the row with a tombstone, its counted grants, its index entry). */
export async function removeDeveloperClient (deps: { platform: PlatformDB }, userId: string, clientId: string): Promise<void> {
  await deleteClient(deps.platform, clientId);
  await releaseLevelGrants(deps.platform, clientId);
  await deps.platform.deletePlatformKv(PREFIX_APP_INDEX + userId + '/' + clientId);
}

/**
 * A new secret for a `client_secret_basic` client, answered once (only its
 * hash is stored). `keepPreviousSeconds` (0 to 30 days, default 0): how long
 * the replaced secret is still accepted. At most MAX_ROTATIONS_PER_DAY a day
 * per client (`too-many-rotations`).
 */
export async function rotateAppSecret (deps: DeveloperDeps, actor: DeveloperActor, clientId: unknown, keepPreviousSeconds: unknown):
Promise<{ app: AppView; clientSecret: string }> {
  assertAvailable(deps.config);
  const live = await ownedClient(deps, actor.userId, clientId);
  if (live.tokenEndpointAuthMethod !== 'client_secret_basic') {
    throw new DeveloperError('not-applicable', 'This application has no client secret (tokenEndpointAuthMethod ' +
      JSON.stringify(live.tokenEndpointAuthMethod) + ').');
  }
  const keep = keepPreviousSeconds ?? 0;
  if (!Number.isInteger(keep) || (keep as number) < 0 || (keep as number) * 1000 > MAX_PREVIOUS_SECRET_WINDOW_MS) {
    throw new DeveloperError('invalid-parameters', 'keepPreviousSeconds must be an integer from 0 to ' + (MAX_PREVIOUS_SECRET_WINDOW_MS / 1000));
  }
  const now = nowOf(deps);
  // A limit per client before the secret is minted (a password-hashing slot).
  const counter = PREFIX_ROTATIONS + live.clientId;
  const refusedUntil = await deps.platform.bumpWindowedCounter(counter, MAX_ROTATIONS_PER_DAY, DAY_MS, now);
  if (refusedUntil != null) {
    throw new DeveloperError('too-many-rotations', `The secret of this application was replaced ${MAX_ROTATIONS_PER_DAY} times in a day, the most it may.`,
      { limit: MAX_ROTATIONS_PER_DAY, retryAfterSeconds: Math.max(1, Math.ceil((refusedUntil - now) / 1000)) });
  }
  // Nothing written (no secret minted, or the update refused or failed): the
  // rotation is not counted.
  let secret: Awaited<ReturnType<typeof mintSecret>>;
  let done: { result: OAuthClient } | null | undefined;
  try {
    secret = await mintSecret();
    done = await updatePlatformKv(store(deps), PREFIX_CLIENT + live.clientId, (raw) => {
      const stored = parseRow(raw);
      if (!owned(stored, actor.userId) || stored.tokenEndpointAuthMethod !== 'client_secret_basic') throw unknownClient(live.clientId);
      const { previousSecretHash: _h, previousSecretExpiresAt: _e, ...rest } = stored;
      const row: OAuthClient = {
        ...rest,
        clientSecretHash: secret.hash,
        ...((keep as number) > 0 && typeof stored.clientSecretHash === 'string'
          ? { previousSecretHash: stored.clientSecretHash, previousSecretExpiresAt: now + (keep as number) * 1000 }
          : {}),
        updatedAt: now,
      };
      return { next: JSON.stringify(checkedClientRow(row, now, stored)), result: row };
    });
  } catch (err) {
    await deps.platform.releaseWindowedCounter(counter).catch(() => {});
    throw err;
  }
  return { app: await appView(deps, done!.result), clientSecret: secret.plaintext };
}

/**
 * The testers of a client: the whole list (replace-all), at most 50
 * usernames of the platform (`usernameExists`), duplicates dropped, the
 * owner's own name dropped (the owner is always a tester). Read at consent
 * on every core when the client's level policy is `testers`. Refused while
 * the publisher is suspended.
 */
export async function setAppTesters (deps: DeveloperDeps, actor: DeveloperActor, clientId: unknown, testers: unknown,
  usernameExists: (username: string) => Promise<boolean>): Promise<{ app: AppView }> {
  assertAvailable(deps.config);
  assertNotSuspended(await publisherOf(deps, actor.userId));
  const live = await ownedClient(deps, actor.userId, clientId);
  if (!Array.isArray(testers) || testers.some((t) => typeof t !== 'string')) {
    throw new DeveloperError('invalid-parameters', `testers must be a list of at most ${MAX_TESTERS} usernames`);
  }
  // Usernames are lower case (a name in another case is the same account).
  const list = [...new Set((testers as string[]).map((t) => t.toLowerCase()))].filter((t) => t !== actor.username);
  const problem = testersProblem(list);
  if (problem != null) throw new DeveloperError('invalid-parameters', 'testers ' + problem);
  const unknown: string[] = [];
  for (const name of list) if (!(await usernameExists(name))) unknown.push(name);
  if (unknown.length > 0) {
    throw new DeveloperError('unknown-testers', 'Not an account of this platform: ' + unknown.join(', '), { usernames: unknown });
  }
  const now = nowOf(deps);
  const done = await updatePlatformKv(store(deps), PREFIX_CLIENT + live.clientId, (raw) => {
    const stored = parseRow(raw);
    if (!owned(stored, actor.userId)) throw unknownClient(live.clientId);
    const { testers: _t, ...rest } = stored;
    const row = { ...rest, ...(list.length > 0 ? { testers: list } : {}), updatedAt: now } as OAuthClient;
    return { next: JSON.stringify(checkedClientRow(row, now, stored)), result: row };
  });
  return { app: await appView(deps, done!.result) };
}

/** The review digest version a submission's `pending.digest` is computed with. */
export const PENDING_DIGEST_VERSION = VALIDATION_DIGEST_VERSION;
