/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { EventsQueryState } from '../../../../storages/interfaces/_shared/types.ts';
import { openUploadedFile } from './helpers/uploadedFiles.ts';
import { claimSingleUseAccept } from './helpers/cmcAcceptClaim.ts';
import { cmcCounterpartyVerifier, cmcGrantConfirmer, cmcPeerPolicy } from './helpers/cmcCounterpartyVerifier.ts';
import { onWorkerStop } from '../workerStop.ts';
import { notifyEventChange, createStoredEventChangeNotifier, notifierByUserId } from './helpers/eventChangeNotifications.ts';
import type { NotifiedEvent } from './helpers/eventChangeNotifications.ts';
import { eventTypesSources } from 'business/src/platformConfig/index.ts';
import type { EventTypesSource } from 'business/src/platformConfig/index.ts';
import { clientFor as clusterKvClientFor } from 'messages/src/cluster_kv.ts';
import { peerWriteRefusal } from 'business/src/autoDeletion/suspensionGate.ts';

import type { MethodNext } from './_types.ts';
import type { MethodContext as BaseMethodContext, UploadedFile } from 'business/src/MethodContext.ts';
import type { ReadStream } from 'node:fs';
const require = createRequire(import.meta.url);
const utils = require('utils');
const errors = require('errors').factory;
const cmc = require('cmc');
const delegation = require('delegation');
const sharedSecrets = require('shared-secrets');
const emailsGuards = require('business/src/emails/guards.ts');
const { peerFetch } = require('business/src/outbound/peerFetch.ts');
const { getDeletionNoticesLocal } = require('business/src/auth/deletionNotices.ts');
const emailsStatus = require('business/src/emails/status.ts');
const { canReadEvent, isEventHiddenByGrants } = require('business/src/accesses/canReadEvent.ts');
const { isComputableEventId, isComputableStreamId, canLearnDeletionAtComputableId } = require('business/src/accesses/computableEventIds.ts') as typeof import('business/src/accesses/computableEventIds.ts');
const { isHiddenStreamId, hiddenRegionOf, mayWriteHidden } = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');
const { isDeepStrictEqual } = require('node:util');
const commonFns = require('./helpers/commonFunctions.ts');
const { readStreamLimits } = require('./helpers/streamLimits.ts');
const { quotaRefusal, quotaAdded, isHeldLocally, passesFullAccount, leavesFullAccountClass, describeAccountLimits } = require('./helpers/accountQuotas.ts') as typeof import('./helpers/accountQuotas.ts');
const { unenforceableQuotas } = require('business/src/limits/accountLimits.ts') as typeof import('business/src/limits/accountLimits.ts');
const { readAccountLimits, fieldRefusal, attachmentsRefusal } = require('./helpers/accountLimits.ts') as typeof import('./helpers/accountLimits.ts');
const methodsSchema = require('../schema/eventsMethods.ts');
const eventSchema = require('../schema/event.ts').default;
const timestamp = require('unix-timestamp');

const { getMall, storeDataUtils } = require('mall');
const accountStreams = require('business/src/system-streams/index.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const { ErrorIds } = require('errors/src/ErrorIds.ts');
const { ErrorMessages } = require('errors/src/ErrorMessages.ts');
const { APIError } = require('errors/src/APIError.ts');
const assert = require('assert');

const eventsGetUtils = require('./helpers/eventsGetUtils.ts');

const { getAPIVersion } = require('middleware/src/project_version.ts');

const { TypeRepository, isSeriesType } = require('business').types;

const { getLogger, ready } = require('@pryv/boiler');
const { getPlatform } = require('platform');
const { getStorageLayer, getUserAccountStorage } = require('storage');
const { createGroupSettingsState } = require('business/src/cmcGroupSettings.ts');
const { buildMallForCmc, buildBackgroundMallForCmc, cmcLoopUserIds, cmcReservedRecoveryDeps } = require('./helpers/cmcMall.ts');
const { buildMemberSweep, cmcSelfIdentityFor: sharedCmcSelfIdentityFor, cmcMemberAccountOf } = require('./helpers/cmcMemberSweep.ts');

const { pubsub } = require('messages');

const CleanDeletedEventsStream = require('./streams/CleanDeletedEventsStream.ts').default;
const ReadableDeletionsStream = require('./streams/ReadableDeletionsStream.ts').default;
const { Readable } = require('node:stream');

const { integrity } = require('business');
/** System-stream config entry from accountStreams.accountMap. */
type SystemStreamConfig = { isEditable?: boolean; isIndexed?: boolean; isUnique?: boolean; regexValidation?: string; [k: string]: unknown };

// Scratchpad fields the events middleware chains stash on the context,
// named and typed (populated mid-chain, hence all optional).
type MethodContext = BaseMethodContext & {
  event?: WireEvent;
  newEvent?: WireEvent;
  oldEvent?: WireEvent;
  accountStreamIds?: string[];
  oldAccountStreamIds?: string[];
  doesEventBelongToAccountStream?: boolean;
  accountStreamId?: string;
  systemStream?: SystemStreamConfig;
  accountStreamIdWithoutPrefix?: string;
  accountFieldClaim?: AccountFieldClaim;
};

// The platform index entry claimed for an account-field event before it is
// written (see claimAccountField / settleAccountFieldClaim).
type AccountFieldClaim = { field: string; value: unknown; previousValue: unknown; isUnique: boolean };

// Per-method param + result shapes mirroring components/api-server/src/schema/eventsMethods.ts.
// Hand-authored. Keep in sync with that file when the wire schema changes.
type ItemDeletion = { id: string; deleted?: number };
type WireEvent = {
  id?: string;
  type?: string;
  streamId?: string;
  streamIds?: string[];
  time?: number;
  duration?: number | null;
  endTime?: number | null;
  content?: unknown;
  description?: string;
  clientData?: Record<string, unknown> | null;
  trashed?: boolean;
  deleted?: number;
  headId?: string | null;
  attachments?: Array<{ id?: string; readToken?: string; size?: number; [k: string]: unknown }>;
  integrity?: string | null;
  [k: string]: unknown;
};
// `streams` wire forms before normalization: single id, array of ids,
// (possibly JSON-stringified) stream-query object, or array of queries.
type EventsGetParams = { streams?: string | Record<string, unknown> | Array<string | Record<string, unknown>>; types?: string[] | null; fromTime?: number; toTime?: number; sortAscending?: boolean; skip?: number; limit?: number; state?: EventsQueryState; modifiedSince?: number; includeDeletions?: boolean; auth?: string; running?: boolean; [k: string]: unknown };
// events.get's result is the streaming Result wrapper (Result.ts), not a
// plain payload: typing it permissively here keeps `result.addStream(...)`
// callable without modeling the full Result class API in this file.
type EventsGetResult = { addStream (name: string, stream: unknown): void; events?: WireEvent[]; eventDeletions?: ItemDeletion[]; [k: string]: unknown };
type EventsGetOneParams = { id: string; includeHistory?: boolean };
type EventsGetOneResult = { event?: WireEvent; history?: WireEvent[] };
type EventsCreateParams = Partial<WireEvent>;
type EventsCreateResult = { event?: WireEvent };
// `files` is refused by the params schema and deleted by updateEvent; uploads
// travel on the method context (`uploadedFiles`), never in the params.
type EventsUpdateParams = { id: string; update: Partial<WireEvent>; files?: unknown };
type EventsUpdateResult = { event?: WireEvent };
type EventsDeleteParams = { id: string };
type EventsDeleteResult = { event?: WireEvent; eventDeletion?: ItemDeletion };
type EventsDeleteAttachmentParams = { id: string; fileId: string };
type EventsDeleteAttachmentResult = { event?: WireEvent };
// Permissive shapes used by middleware that appears in multiple method
// chains. Per-method param/result schemas remain narrow at the
// method-specific middleware call sites; cross-chain shared functions
// just need an open-ended carrier that doesn't fight TS at the field
// reads they perform on a heterogeneous payload.
type EventsCreateOrUpdateParams = { update?: Partial<WireEvent>; [k: string]: unknown } & Partial<WireEvent>;
type EventsCreateOrUpdateResult = { event?: WireEvent; [k: string]: unknown };
type EventsAnyParams = { [k: string]: unknown };
type EventsAnyResult = { event?: WireEvent; eventDeletion?: ItemDeletion; [k: string]: unknown };

// Type repository that will contain information about what is allowed/known
// for events.
const typeRepo = new TypeRepository();

// The CMC retry loop's schedulers (null when not started in this process),
// kept so they can be stopped at shutdown.
type CmcRetryLoopHandle = { stopAll?: () => Promise<void> } | null;
let cmcRetryLoop: CmcRetryLoopHandle = null;
async function stopCmcRetryLoop (): Promise<void> {
  const handle = cmcRetryLoop;
  cmcRetryLoop = null;
  if (handle?.stopAll != null) await handle.stopAll();
}

// Background-retry backoff for a failed event-types dictionary fetch: start at
// 5s, double up to 5min, then hold. Retries continue for the process lifetime
// while degraded, so a core that booted without the dictionary self-heals once
// the endpoint is reachable.
const EVENT_TYPES_RETRY_START_MS = 5000;
const EVENT_TYPES_RETRY_MAX_MS = 300000;

// Load the dictionary once, awaited by boot. On failure the core stays UP but
// degraded and a background retry is scheduled.
// The sources: the platform store's value first when there is one, then the
// core's local value (business/src/platformConfig `eventTypesSources`).
async function initEventTypesDictionary (sources: EventTypesSource[], apiVersion: string): Promise<void> {
  try {
    const url = await typeRepo.tryUpdateFrom(sources, apiVersion, eventTypesFallback);
    const state = typeRepo.getLoadState();
    getLogger('typeRepo').info(`Event-types dictionary loaded (version ${state.version ?? 'unknown'}) from ${url}`);
  } catch (err: unknown) {
    getLogger('typeRepo').error(
      'Event-types dictionary unavailable at boot; running on the embedded fallback ' +
      `(version ${typeRepo.getLoadState().embeddedVersion ?? 'unknown'}) and REFUSING unknown ` +
      `event types until it loads. Cause: ${(err as Error).message ?? String(err)}`);
    scheduleEventTypesRetry(sources, apiVersion, EVENT_TYPES_RETRY_START_MS);
  }
}

function eventTypesFallback (failed: string, next: string, err: Error): void {
  getLogger('typeRepo').warn(`[platform-config-fallback] service.eventTypes from the platform store (${failed}) could not be loaded ` +
    `(${err.message}): this core's local value (${next}) is used`);
}

// Retry the dictionary fetch in the background with exponential backoff, until
// it succeeds. Timers are unref'd so they never keep the process alive.
function scheduleEventTypesRetry (sources: EventTypesSource[], apiVersion: string, delayMs: number): void {
  const timer = setTimeout(() => {
    typeRepo.tryUpdateFrom(sources, apiVersion, eventTypesFallback).then(
      () => {
        const state = typeRepo.getLoadState();
        getLogger('typeRepo').info(`Event-types dictionary recovered (version ${state.version ?? 'unknown'}); unknown types are validated again.`);
      },
      (err: unknown) => {
        getLogger('typeRepo').error(`Event-types dictionary still unavailable; core stays degraded and keeps retrying. Cause: ${(err as Error).message ?? String(err)}`);
        scheduleEventTypesRetry(sources, apiVersion, Math.min(delayMs * 2, EVENT_TYPES_RETRY_MAX_MS));
      }
    );
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}

export default async function (api: { register (...args: unknown[]): unknown }) {
  const config = await ready();
  // Lazy getters instead of slice captures. `filesReadTokenSecret`
  // drives the HMAC of every attachment file-read token; if the
  // captured slice were undefined at api-register time, every
  // attachment download would silently HMAC against undefined. The boot
  // config validation (it refuses the `REPLACE ME` placeholder the default
  // config ships) guarantees the key is populated and the
  // getter pattern guarantees mid-process config changes (tests +
  // future dynamic-config sources) reach the per-request callsites.
  const getAuth = () => config.get('auth');
  const getUpdates = () => config.get('updates');
  const eventTypesUrls = eventTypesSources(config);
  const usersRepository = await getUsersRepository();
  const mall = await getMall();
  const platform = await getPlatform();
  await getStorageLayer();
  // `:system:email` reads also return the read-only `verification/email` event
  emailsStatus.registerVerificationEvent();

  // Compose a mall-with-accesses for the CMC modules' deps (adapter over
  // storageLayer.accesses + token-auth cache invalidation). Shared by every
  // CMC wiring site; see methods/helpers/cmcMall.ts. Passing the raw Mall (no
  // `accesses`) would silently no-op anything the handlers do via mall.accesses.
  const mallForCmc = await buildMallForCmc();
  // The same, for the work that outlives the request (dispatch, retry loop):
  // nothing is written for an account erased meanwhile.
  const backgroundMallForCmc = await buildBackgroundMallForCmc();
  // The events the CMC handlers write outside an API call notify like an API
  // write of the row as stored (see eventChangeNotifications.ts).
  const notifyStoredEventChange = createStoredEventChangeNotifier(
    (userId: string, eventId: string) => mall.events.getOne(userId, eventId), getLogger('cmc:notify'));
  await eventsGetUtils.init();

  // Initialise the project version as soon as we can.
  const version = await getAPIVersion();

  // Load the event-types dictionary. Await the first attempt so a healthy core
  // is validating against the published set before it serves (no startup window
  // where a just-published type would be refused). On failure the core still
  // boots, but it runs DEGRADED: it logs at error, refuses unknown types (see
  // `validateEventContentAndCoerce`) rather than accept them unvalidated, and
  // retries in the background with backoff until the dictionary loads.
  await initEventTypesDictionary(eventTypesUrls, version);

  const logger = getLogger('methods:events');
  const bootLimits = readAccountLimits((key: string) => config.get(key));
  const quotaProblem = unenforceableQuotas(bootLimits, mall.missingLocalUsageMethods());
  if (quotaProblem != null) throw new Error(quotaProblem);
  getLogger('account-limits').info('account limits: ' + describeAccountLimits(bootLimits));

  /**
   * Move the account's `storageUsed.attachedFiles` by the bytes a call added
   * (or, negative, removed), approximately, between two passes of the
   * storage-size job: written and told to its scoped listeners only when the
   * figure changes. Logged, never raised: the call's own write is done.
   */
  async function adjustAttachedFiles (context: MethodContext, deltaBytes: number, what: string): Promise<void> {
    try {
      await usersRepository.adjustAttachedFiles(context.user.id!, deltaBytes);
    } catch (err) {
      logger.warn(`${what}: storageUsed not updated: ${(err as Error).message}`);
    }
  }

  // RETRIEVAL

  // Hidden regions (business/src/streams/hiddenRegions.ts: the CMC and
  // account-delegation internal subtrees) are kept out of every read by the
  // shared table, whether the owning plugin is active or not: the scrub step
  // of events.get, the expansion exclusion, and the 404 of a single read.
  // Shared by the read (events.get) and write (events.create)
  // registrations below, declared here because `events.get` registers
  // first and `api.register` captures the value eagerly.
  const cmcEnsureReservedParentsHook = cmc.createEnsureReservedParentsHook({
    mall,
    logger: getLogger('cmc:ensure-reserved-parents'),
  });
  const cmcEnsureAcceptScopeHook = cmc.createEnsureAcceptScopeHook({
    mall,
    logger: getLogger('cmc:ensure-accept-scope'),
  });

  // Shared-secret items are ordinary events, so the ordinary events API can
  // reach them: these keep it from being a way around their lifecycle.
  const sharedSecretsEnsureOnRead = sharedSecrets.createEnsureStreamsOnReadHook({
    mall,
    logger: getLogger('shared-secrets:ensure-on-read')
  });
  const sharedSecretsCreateGuard = sharedSecrets.createEventCreateGuard({ errors });
  const sharedSecretsUpdateGuard = sharedSecrets.createEventUpdateGuard({ errors });
  const sharedSecretsDeleteGuard = sharedSecrets.createEventDeleteGuard({
    errors,
    now: () => timestamp.now()
  });

  // The multiple-emails container events are ordinary events too; these keep the
  // events API from becoming a way to forge a verified address. Every mutation
  // must go through the account methods.
  const emailsCreateGuard = emailsGuards.createEventCreateGuard({ errors });
  const emailsUpdateGuard = emailsGuards.createEventUpdateGuard({ errors });
  const emailsDeleteGuard = emailsGuards.createEventDeleteGuard({ errors });

  api.register(
    'events.get',
    sharedSecretsEnsureOnRead,
    eventsGetUtils.coerceStreamsParam,
    // AFTER coerceStreamsParam so params.streams is always an array: a
    // single-value `streams=<id>` arrives as a bare string and would slip past
    // an array filter placed earlier.
    eventsGetUtils.scrubHiddenStreamIds,
    eventsGetUtils.coerceAndValidateContentQueryParams,
    commonFns.getParamsValidation(methodsSchema.get.params),
    eventsGetUtils.applyDefaultsForRetrieval,
    // Lazy-provision the reserved :_cmc:* parents when the query
    // references them. Must sit BEFORE the stream-query validation
    // below, which 404s ids that don't resolve: without it, an
    // account whose first CMC operation is a read (an inbox watcher)
    // never gets the tree and every poll fails (#111). Runs after
    // coerceStreamsParam so params.streams is in its array form.
    cmcEnsureReservedParentsHook,
    eventsGetUtils.transformArrayOfStringsToStreamsQuery,
    eventsGetUtils.validateStreamsQueriesAndSetStore,
    eventsGetUtils.validateContentQueryStores,
    eventsGetUtils.streamQueryCheckPermissionsAndReplaceStars,
    eventsGetUtils.streamQueryAddForcedAndForbiddenStreams,
    eventsGetUtils.streamQueryExpandStreams,
    eventsGetUtils.streamQueryAddHiddenStreams,
    eventsGetUtils.refuseSharedSecretContentConditions,
    eventsGetUtils.findEventsFromStore.bind(
      null,
      () => getAuth().filesReadTokenSecret
    ),
    includeLocalStorageDeletionsIfRequested
  );

  async function includeLocalStorageDeletionsIfRequested (context: MethodContext, params: EventsGetParams, result: EventsGetResult, next: MethodNext) {
    if (params.modifiedSince == null || !params.includeDeletions) {
      return next();
    }
    // Deletion records keep no streams (unless the deletion mode keeps
    // everything): an access that does not read the whole store sees only the
    // records whose kept streams it can read, so none in the other modes.
    // A record with streams is filtered like a live event read, for every
    // access: reading the whole store does not reach hidden account fields,
    // the emails container (for a non-personal access) nor the hidden regions
    // (for any access, the personal one included). A record without streams at
    // an id a caller can compute goes to the personal access, and to an access
    // reading the whole store that reads where the plugin keeps such events
    // (see events.getOne).
    const personal = context.access.isPersonal();
    const wholeStore = await context.access.canReadWholeStore('local');
    if (!wholeStore && config.get('versioning:deletionMode') !== 'keep-everything') {
      result.addStream('eventDeletions', Readable.from([]));
      return next();
    }
    const deletedEvents = await mall.events.getDeletionsStreamed('local', context.user.id, { deletedSince: params.modifiedSince },
      { limit: params.limit, skip: params.skip, sortAscending: params.sortAscending });
    const readable = utils.pipeThrough(deletedEvents,
      new ReadableDeletionsStream(context.access, { keepRecordsWithoutStreams: personal || wholeStore, keepComputableIdsWithoutStreams: personal }));
    // remove properties of events that shouldn't be exposed
    result.addStream('eventDeletions', utils.pipeThrough(readable, new CleanDeletedEventsStream()));
    next();
  }

  api.register(
    'events.getOne',
    commonFns.getParamsValidation(methodsSchema.getOne.params),
    findEvent,
    checkIfAuthorized,
    includeHistoryIfRequested
  );

  async function findEvent (context: MethodContext, params: EventsGetOneParams, result: EventsGetOneResult, next: MethodNext) {
    try {
      const event = await mall.events.getOne(context.user.id, params.id);
      if (event == null) { return next(errors.unknownResource('event', params.id)); }
      context.event = event;
      next();
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
  }
  async function checkIfAuthorized (context: MethodContext, params: EventsGetOneParams, result: EventsGetOneResult, next: MethodNext) {
    if (!context.event) { return next(); }
    const event = context.event;
    delete context.event;
    // special case no streamIds on event && deleted
    if (event.streamIds == null) { // event might be deleted - limit result to deleted property
      // The deletions listing's rule: a record without streams is shown to an
      // access that reads the whole store only; to any other it is unknown.
      // At an id a caller can compute, it is shown to the personal access, and
      // to an access reading the whole store only when it reads where the
      // plugin keeps the events at such ids: reading the whole store may still
      // keep it out of where the live event was (a named-only or hidden
      // region), and the record would tell that it existed.
      if (!context.access.isPersonal() &&
          (!(await context.access.canReadWholeStore('local')) ||
           (isComputableEventId(params.id) && !(await canLearnDeletionAtComputableId(context.access, params.id))))) {
        return next(errors.unknownResource('event', params.id));
      }
      context.auditRecordCount = 1; // disclosed one record's existence (breach-scope)
      result.event = { id: event.id, deleted: event.deleted };
      return next();
    }
    // An event of a hidden region is unknown to every access, the personal one
    // included and with no read exception: never tell that it exists.
    if (event.streamIds.some(isHiddenStreamId)) return next(errors.unknownResource('event', params.id));

    // same exclusions as events.get; an event this access cannot read is refused with `forbidden` (403).
    // Kept on purpose (not 404): event ids are random, and the answer is long-standing.
    // An id a caller can compute (business/src/accesses/computableEventIds.ts)
    // answers as a missing event instead: a 403 would tell that it exists.
    if (!(await canReadEvent(context.access, event))) {
      return next(isComputableEventId(params.id) ? errors.unknownResource('event', params.id) : errors.forbidden());
    }
    // Stored attachments always carry ids; the wire type keeps them optional.
    event.attachments = setFileReadToken(context.access, event.attachments as Array<{ id: string; readToken?: string }> | undefined);
    context.auditRecordCount = 1; // returned one record (breach-scope)
    // A shared-secret item reads without its secret, signature value and key hash;
    // a counterparty reads a chat's `sentBy` in its forwarded shape only.
    result.event = cmc.chatEventForReader(context.access, sharedSecrets.redactForRead(event));
    return next();
  }
  async function includeHistoryIfRequested (context: MethodContext, params: EventsGetOneParams, result: EventsGetOneResult, next: MethodNext) {
    if (!params.includeHistory) {
      return next();
    }
    // history is fetched in an extra step due to initial implementation,
    // now that mall.events.get return all in a single call, it coul be implement all at once
    try {
      const events = await mall.events.getHistory(context.user.id, params.id);
      result.history = [];
      for (const e of events as WireEvent[]) {
        if (result.event!.streamIds == null) { // event might be deleted - limit result to modified property
          result.event = { id: e.id, modified: e.modified };
        } else if (Array.isArray(e.streamIds) && await canReadEvent(context.access, e)) {
          // Each version is checked like the head: an event moved out of a
          // stream the access cannot read keeps its earlier versions there.
          result.history!.push(cmc.chatEventForReader(context.access, sharedSecrets.redactForRead(e)));
        }
      }
      // Breach-scope: includeHistory discloses N prior versions alongside the
      // head, so the read's record count is 1 + the history length, not 1.
      if (Array.isArray(result.history) && result.history.length > 0) {
        const head = typeof context.auditRecordCount === 'number' ? context.auditRecordCount : 1;
        context.auditRecordCount = head + result.history.length;
      }
      next();
    } catch (err) {
      next(errors.unexpectedError(err));
    }
  }

  // -------------------------------------------------------------------- CREATE

  const cmcContentValidationHook = cmc.createCmcContentValidationHook({ errors });
  // Group accounts: a membership offer may only ask what a membership may
  // hold; the server's offboarding record is never written by a client.
  const cmcMembershipOfferHook = cmc.createMembershipOfferHook({ errors });
  const cmcMemberRevokeWriteGuard = cmc.createMemberRevokeWriteGuardHook({ errors });
  // The member access mint: its per-core settings, the registry (the
  // budgets per membership, shared by the workers of this core through the
  // cluster key/value store; the in-flight lock per membership and patient,
  // per worker), the write-time gate (a refused ask is an API error) and the
  // strip of the outcome fields a client may not write.
  const cmcMemberAccessOptions = cmc.memberAccessOptionsFromConfig(config);
  const positiveOr = (value: unknown, fallback: number): number =>
    (typeof value === 'number' && Number.isFinite(value) && value > 0) ? value : fallback;
  const cmcMemberMintLogger = getLogger('cmc:member-mint-budget');
  // Read on every call, so a configuration change applies without a restart;
  // an ask budget set below the mint budget is raised to it, said once.
  let cmcMemberMintClampSaid: string | null = null;
  const cmcMemberMintLimits = () => {
    const limits = cmc.memberMintLimitsFromConfig(config);
    if (limits.clamped.length > 0) {
      const said = JSON.stringify(limits);
      if (said !== cmcMemberMintClampSaid) {
        cmcMemberMintClampSaid = said;
        cmcMemberMintLogger.warn('cmc:memberAccess: the ask budget is below the mint budget (a mint is also an ask); raised to it', {
          raised: limits.clamped, askBurst: limits.ask.burst, askRatePerMinute: limits.ask.perMinute,
        });
      }
    }
    return limits;
  };
  type MintBudgetKv = {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown, opts?: { ttlMs?: number; ifEquals?: unknown }) => Promise<boolean>;
  };
  let cmcMemberMintKv: MintBudgetKv | null = null;
  const cmcMemberMintKvOf = (): MintBudgetKv => (cmcMemberMintKv ??= clusterKvClientFor() as MintBudgetKv);
  const cmcMemberMintRegistry = cmc.createMemberMintRegistry({
    limits: cmcMemberMintLimits,
    maxInFlightPerMembership: positiveOr(config.get('cmc:memberAccess:maxInFlightPerMembership'), cmc.constants.MEMBER_ACCESS_CONFIG_DEFAULTS.maxInFlightPerMembership),
    store: {
      get: (key: string) => cmcMemberMintKvOf().get(key),
      set: (key: string, value: unknown, opts?: { ttlMs?: number; ifEquals?: unknown }) => cmcMemberMintKvOf().set(key, value, opts),
    },
    logger: cmcMemberMintLogger,
  });
  const cmcMemberAccessGateHook = cmc.createMemberAccessGateHook({
    errors,
    mall: mallForCmc,
    options: cmcMemberAccessOptions,
    registry: cmcMemberMintRegistry,
    logger: getLogger('cmc:member-access-gate'),
    notifyEventChanged: notifierByUserId(notifyStoredEventChange, (userId: string) => usersRepository.getUsernameForUserId(userId)),
  });
  // The gate holds the pair's lock and a mint token until the dispatch
  // settles them. A step between the gate and the dispatch that fails (the
  // store refusing the event, an id already taken, ...) ends the chain before
  // the dispatch: each such step settles them on its failure (once per
  // request; a no-op for any other request).
  const settleMemberMintOnFailure = <P, R>(step: (context: MethodContext, params: P, result: R, next: MethodNext) => unknown) => {
    const settle = (context: MethodContext) => cmc.settleMemberMint(cmcMemberMintRegistry, (context as { cmc?: unknown }).cmc) as Promise<void>;
    const wrapped = function (context: MethodContext, params: P, result: R, next: MethodNext) {
      const onNext = (err?: unknown) => {
        if (err == null) return next();
        settle(context).then(() => next(err as Error), () => next(err as Error));
      };
      let returned: unknown;
      try {
        returned = step(context, params, result, onNext);
      } catch (err) {
        settle(context).catch(() => {});
        throw err;
      }
      if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(returned).then(null, async (err: unknown) => {
          await settle(context).catch(() => {});
          throw err;
        });
      }
      return returned;
    };
    Object.defineProperty(wrapped, 'name', { value: step.name });
    return wrapped;
  };
  const cmcMemberAccessServerOwnedFieldsHook = cmc.createMemberAccessServerOwnedFieldsHook();
  // The offboarding sweep (shared with the accesses and delegations wiring).
  const cmcMemberSweep = await buildMemberSweep(api);
  // Account-delegation namespace + lifecycle guards. Gated on
  // `delegation:active` (default true); when inactive each slot is a
  // passthrough so the register chains stay structurally identical.
  const delegationActive = config.get('delegation:active') !== false;
  const delegationPassthrough = (context: MethodContext, params: unknown, result: unknown, next: MethodNext) => next();
  const delegationEventsWriteGuardHook = delegationActive
    ? delegation.createEventsWriteGuardHook({ errors })
    : delegationPassthrough;
  const delegationEventsUpdateGuardHook = delegationActive
    ? delegation.createEventsUpdateGuardHook({ errors })
    : delegationPassthrough;
  const delegationEventsDeleteGuardHook = delegationActive
    ? delegation.createEventsDeleteGuardHook({ errors })
    : delegationPassthrough;
  const cmcInboxWriteHook = cmc.createInboxWriteHook({ errors });
  // The CMC triggers that mint or widen access (accept, scope update) require
  // a personal token; other tokens hand off to app-web-user-account via the
  // @pryv/cmc helpers. A revoke is not gated here (see the revoke gate below).
  const cmcAcceptAccessGateHook = cmc.createCmcAcceptAccessGateHook({ errors });
  // A revoke naming a relationship access the writer may not delete is
  // refused before it is stored (the accesses.delete rule, as handleRevoke
  // applies it at dispatch).
  const cmcRevokeAccessGateHook = cmc.createCmcRevokeAccessGateHook({ errors, mall: mallForCmc });
  // A scope update widens a data grant outside accesses.create, with no
  // delegation lineage: refuse it to a token obtained through account
  // delegation. Publishing an offer too: its capability access, and the
  // back-channel access its acceptance creates, are written storage-direct on
  // this account. The accept is NOT in the set: its data grant carries the
  // delegation lineage (handleAccept, from `triggerAccess`), so a delegate may
  // accept a consent for the account it manages and detach revokes it.
  // A group membership approved by a delegate administrator carries the
  // delegation lineage (it ends at detach) but is not a delegate token: the
  // patient invites a member publishes through it are the group's. The
  // exemption covers the invite only (a membership cannot write a scope
  // update anyway: it is peer-delivered and skipped).
  const delegationDelegatedGrantGuardHook = delegationActive
    ? delegation.createDelegatedGrantGuardHook({ errors }, new Set([cmc.ET_SYSTEM_SCOPE_UPDATE, cmc.ET_REQUEST]), {
      exempt: (access: unknown, type: string) => type === cmc.ET_REQUEST &&
        (access as { clientData?: { cmc?: { role?: unknown } } } | null | undefined)?.clientData?.cmc?.role === cmc.ROLE_MEMBER,
    })
    : delegationPassthrough;
  // Delegation lineage reader for the CMC accept (approvedBy stamp + data
  // grant marker). Null for every access when delegation is inactive, like
  // the accesses.create lineage hook.
  const delegationLineageOf = delegationActive
    ? (access: unknown) => delegation.lineageOf(access)
    : (_access: unknown) => null;
  const delegationRelationshipExists = async (userId: string, relId: string): Promise<boolean> =>
    (await delegation.store.findAnchorByRelId(mallForCmc, userId, relId)) != null;
  // Whether an account's primary email address is proved, for a consent offer
  // that requires it.
  const cmcPrimaryEmailProved = async (userId: string): Promise<boolean> => {
    const email = await usersRepository.getOnePropertyValue(userId, 'email');
    if (typeof email !== 'string' || email === '') return false;
    return (await emailsStatus.primaryVerification(userId, email)).content.verified;
  };
  // `content.approvedBy` on an accept: server-owned, stamped from the writing
  // access when it is delegation-derived, a client-supplied one dropped.
  const cmcAcceptStampingHook = cmc.createAcceptStampingHook({ lineageOf: delegationLineageOf });
  const cmcAcceptPreserveHook = cmc.createAcceptPreserveHook({ errors });
  // Forge-prevention: stamp content.from from access identity when a
  // counterparty-marked access writes a chat/system message into a
  // per-app stream. inboxWriteHook covers :_cmc:inbox; this hook covers
  // everything else. Local self-writes (personal/app token) pass
  // through unchanged: they aren't a cross-actor forge vector.
  // A member's chat: `sentBy` per the group's `memberAttribution` setting
  // (account field `cmcGroup`), the pseudonym key held in the group's
  // plugin-internal ledger stream.
  const cmcCounterpartyFromStampingHook = cmc.createCounterpartyFromStampingHook({
    errors,
    mall: mallForCmc,
    logger: getLogger('cmc:member-attribution'),
    memberAttributionOf: async (userId: string) =>
      (await createGroupSettingsState(await getUserAccountStorage()).get(userId)).memberAttribution,
  });
  // A counterparty's direct chat (or user alert / ack) write is refused when
  // the relationship's features turn it off: 403, `data.id` the CMC id. A
  // membership's chat is admitted only as a reply on a patient chat stream of
  // its teams, within the membership's chat budget (shared with the mint's
  // registry, `cmc:memberAccess:chatRatePerMinute` / `chatBurst`).
  const cmcCounterpartyFeatureGateHook = cmc.createCounterpartyFeatureGateHook({ errors, registry: cmcMemberMintRegistry, mall: mallForCmc });
  // A chat's server-owned `sentBy` (and a member's `content.from`) settled
  // before the event-type content validation judges the content.
  // A peer's `{ pseudonym }` is kept only when the catalogue in force accepts
  // it: a core still on a catalogue without it drops the value (the message
  // arrives unattributed) instead of refusing the delivery.
  const cmcChatServerOwnedFieldsHook = cmc.createChatServerOwnedFieldsHook({
    mall: mallForCmc,
    acceptsPseudonymSentBy: async () => {
      if (!typeRepo.isKnown(cmc.ET_CHAT)) return true;
      try {
        await typeRepo.validate({ type: cmc.ET_CHAT, content: { content: 'x', sentBy: { pseudonym: 'mp_' + 'A'.repeat(22) } } });
        return true;
      } catch (_err) {
        return false;
      }
    },
  });
  // App and shared accesses: the plugin-internal subtree only through the
  // capability's own responses stream (create), and the create-time CMC
  // protections on update (no inbox / internal records, no protocol retyping,
  // content validated, counterparty `content.from` stamped).
  const cmcInternalWriteGuard = cmc.createInternalWriteGuardHook({ errors });
  const cmcEventUpdateGuard = cmc.createEventUpdateGuardHook({ errors });
  const cmcEventDeleteGuard = cmc.createEventDeleteGuardHook({ errors });
  // `claimAccept`: one accept takes a single-use link (cmcAcceptClaim.ts).
  const cmcCapabilityResponseHook = cmc.createCapabilityResponseHook({
    errors,
    mall: mallForCmc,
    logger: getLogger('cmc:capability-response'),
    claimAccept: claimSingleUseAccept,
    peerPolicy: cmcPeerPolicy(),
  });
  // What a counterparty writes through its relationship access is refused
  // when its platform is not one this one exchanges with; its revoke is not.
  const cmcPeerHostGateHook = cmc.createPeerHostGateHook({ errors, peerPolicy: cmcPeerPolicy(), mall: mallForCmc, logger: getLogger('cmc:peer-policy') });
  // Takes the access token OUT of an accept / refuse / back-channel record
  // before it is persisted, and carries it on context.cmc.credentials for the
  // dispatch middleware. Without this the row is stored exactly as sent and
  // only scrubbed by a later status stamp, so it holds a live credential in
  // between: a window `notify` actively advertises to socket subscribers.
  const cmcCredentialStashHook = cmc.createCredentialStashHook();
  const cmcDispatchLogger = getLogger('cmc:dispatch');
  // The identity this core presents for an account (username + canonical
  // host); shared with the member sweep, see helpers/cmcMemberSweep.ts.
  const cmcSelfIdentityFor = sharedCmcSelfIdentityFor;
  // capabilityMintHook needs cmcSelfIdentityFor to stamp the canonical
  // requester identity on the offer event (the accepter verifies it against
  // the capability URL, and does not fall back to the per-user URL
  // hostname). Wired AFTER cmcSelfIdentityFor is declared.
  const cmcCapabilityMintHook = cmc.createCapabilityMintHook({
    mall: mallForCmc,
    errors,
    idGen: () => require('crypto').randomBytes(16).toString('base64url'),
    logger: getLogger('cmc:capability-mint'),
    selfIdentityFor: cmcSelfIdentityFor,
  });
  // AFTER createEvent persists the consent/request-cmc
  // trigger and the mall assigns its real id, stamp that id onto the
  // capability access's `clientData.cmc.requestEventId`. The mint hook
  // can't do this: it runs pre-persist when event.id is null.
  // Without this post-stamp, the inviteEventId-on-inbox-mirror
  // degrades silently on real-deploy because the source field is null.
  const cmcCapabilityPostCreateHook = cmc.createCapabilityPostCreateHook({
    mall: mallForCmc,
    errors,
    logger: getLogger('cmc:capability-post-create'),
  });
  // The retry queue keeps a pending record's credentials (a peer endpoint, a
  // capability URL) sealed under the core's token protection; set once per
  // process, before anything can be queued (the dispatch, the revoke and
  // delete hooks, the loop).
  {
    const tokenProtection = require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(config);
    cmc.configureRetryCredentialSeal({
      seal: (context: string, value: string) => tokenProtection.sealSecret(context, value),
      open: (context: string, stored: string) => tokenProtection.openSecret(context, stored),
    });
  }
  const cmcDispatchMiddleware = cmc.createDispatchMiddleware({
    mall: backgroundMallForCmc,
    fetch: peerFetch,
    timeoutMs: 15_000,
    logger: cmcDispatchLogger,
    selfIdentityFor: cmcSelfIdentityFor,
    // A counterparty's claimed identity is taken only on its own endpoint.
    verifyCounterparty: cmcCounterpartyVerifier(),
    confirmGrant: cmcGrantConfirmer(),
    peerPolicy: cmcPeerPolicy(),
    // A member's stated account id is recorded only when this platform confirms it.
    memberAccountOf: cmcMemberAccountOf,
    lineageOf: delegationLineageOf,
    relationshipExists: delegationRelationshipExists,
    primaryEmailProved: cmcPrimaryEmailProved,
    memberAccess: cmcMemberAccessOptions,
    mintRegistry: cmcMemberMintRegistry,
    memberSweep: cmcMemberSweep,
    // An incoming accept the retry loop runs again takes the link's claim.
    claimAccept: claimSingleUseAccept,
    // Nothing is queued for a loop that is off: the queue would only grow.
    enqueueRetries: config.get('cmc:retryLoop:enabled') === true,
  }, (context: MethodContext) => {
    // Per-request: bind a notifyEventChanged that notifies THIS user of the
    // events the dispatch writes itself (status stamps, inbox copies). Those
    // writes bypass the request chain, so without this neither the coarse
    // listeners nor the scoped subscriptions and webhooks would see them.
    const user = context?.user;
    return {
      notifyEventChanged: (_userId: string, event: { id?: string } | null | undefined) => {
        if (user?.id != null && user.username != null) {
          notifyStoredEventChange({ id: user.id, username: user.username }, event?.id); // never rejects
        }
      },
      // Carry the trigger-writer's AccessLogic into the dispatch deps so
      // handleAccept can run canCreateAccess on the data-grant payload
      // before mall.accesses.create, the same chain check the api-server's
      // accesses.create route enforces. Defense-in-depth complement to
      // cmcAcceptAccessGateHook (which rejects non-personal tokens before
      // dispatch even runs).
      triggerAccess: context?.access,
    };
  });
  // A stream id has several store-prefixed spellings that the store resolves
  // to one stream (`:local:<id>`, `:account::system:email`, ...). Every guard
  // below compares the canonical spelling, so the aliases are rewritten once,
  // first, before the shared-secrets / emails / plugin / account guards. The
  // mall stores the canonical value whatever spelling it is given, so no
  // stored value changes.
  function canonicalizeEventStreamIds (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    const event = params?.update != null ? params.update : params;
    if (event != null && Array.isArray(event.streamIds)) {
      event.streamIds = event.streamIds.map((s: string) => (typeof s === 'string' ? storeDataUtils.canonicalStreamId(s) : s));
    }
    next();
  }
  /**
   * events.create / events.update: an event is never written into a hidden
   * region (business/src/streams/hiddenRegions.ts), for any access, whether
   * the owning plugin is active or not: refused with the region's own error,
   * decided on the id before any existence or permission check, so the answer
   * is the same for an existing and a missing hidden stream. The one exception
   * is a region's declared write exception on create (a CMC capability posting
   * into its own responses stream). Events already in a region are refused by
   * id (refusalForWriteById).
   */
  function refuseHiddenEventWrites (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    const isUpdate = params?.update != null;
    const event = (isUpdate ? params.update : params) as { streamIds?: unknown; streamId?: unknown } | null | undefined;
    const named: unknown[] = [...(Array.isArray(event?.streamIds) ? event.streamIds : []), event?.streamId];
    for (const id of named) {
      const region = hiddenRegionOf(id);
      if (region == null) continue;
      if (!isUpdate && mayWriteHidden(context.access, id)) continue;
      const data = { id: region.eventWriteRefusal.id, streamId: storeDataUtils.canonicalStreamId(id as string) };
      const message = 'Events cannot be written in ' + region.root + ' and its streams with this access';
      return next(region.eventWriteRefusal.kind === 'forbidden' ? errors.forbidden(message, data) : errors.invalidOperation(message, data));
    }
    next();
  }
  // Size limits of the fields and of the attachments list (limits.fields,
  // limits.events), on what the call sends: before any hook stamps it.
  function checkEventSizesForCreate (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    next(fieldRefusal(limits, 'content', params.content) ??
      fieldRefusal(limits, 'clientData', params.clientData) ??
      fieldRefusal(limits, 'description', params.description) ??
      attachmentsRefusal(limits, 0, uploadedFilesOf(context).length));
  }
  // Account quotas (limits.account), once the caller is known to be allowed to
  // create here and before any hook with an effect of its own.
  async function checkEventQuotasForCreate (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    const event = context.newEvent!;
    if ((limits.maxEvents <= 0 && limits.maxAttachmentBytes <= 0) || !isHeldLocally(event.streamIds)) return next();
    const files = uploadedFilesOf(context);
    const userId = context.user.id!;
    const bytesRefusal = files.length > 0 ? await quotaRefusal(userId, limits, { attachmentBytes: totalSize(files) }) : null;
    if (bytesRefusal != null) return next(bytesRefusal);
    const refusal = await quotaRefusal(userId, limits, { events: 1 });
    if (refusal != null && (refusal as { id?: unknown }).id === ErrorIds.QuotaExceeded) {
      try {
        if (await passesFullAccount(userId, context.access, event, mallForCmc)) return next();
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
    }
    next(refusal);
  }
  // An update adds to the account only by the files it carries, or by turning
  // an event a full account was allowed to hold into an ordinary one.
  async function checkEventQuotasForUpdate (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    const files = uploadedFilesOf(context);
    const limits = readAccountLimits((key: string) => config.get(key));
    if ((limits.maxEvents <= 0 && limits.maxAttachmentBytes <= 0) || !isHeldLocally(context.oldEvent!.streamIds)) return next();
    next(await quotaRefusal(context.user.id!, limits, {
      ...(files.length > 0 ? { attachmentBytes: totalSize(files) } : {}),
      ...(leavesFullAccountClass(context.oldEvent!, context.newEvent!) ? { events: 0 } : {})
    }));
  }
  // The same for an update, once the event is loaded: only what the update
  // carries is checked, against what is stored.
  function checkEventSizesForUpdate (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    // Invariant: applyPrerequisitesForUpdate landed the stored and the merged event.
    const stored = context.oldEvent!;
    const merged = context.newEvent!;
    for (const field of ['content', 'clientData', 'description'] as const) {
      if (params.update?.[field] === undefined) continue;
      const refusal = fieldRefusal(limits, field, merged[field], stored[field]);
      if (refusal != null) return next(refusal);
    }
    next(attachmentsRefusal(limits, stored.attachments?.length ?? 0, uploadedFilesOf(context).length));
  }
  api.register(
    'events.create',
    commonFns.getParamsValidation(methodsSchema.create.params),
    // A suspended account takes a peer's notices only (see suspensionGate.ts).
    function suspendedPeerWriteGuard (context: MethodContext, params: Record<string, unknown>, _result: unknown, next: MethodNext) {
      if (context.allowedWhileSuspended === 'peer-write' && peerWriteRefusal(params)) return next(errors.accountSuspended());
      next();
    },
    checkEventSizesForCreate,
    canonicalizeEventStreamIds,
    refuseHiddenEventWrites,
    sharedSecretsCreateGuard,
    emailsCreateGuard,
    // Personal-token accept / refuse triggers: create the app scope they
    // are written on when absent. Must run before the stream existence
    // check in normalizeStreamIdAndStreamIds.
    cmcEnsureAcceptScopeHook,
    normalizeStreamIdAndStreamIds,
    applyPrerequisitesForCreation,
    // Refused for a delegation-derived token whatever the content says.
    delegationDelegatedGrantGuardHook,
    cmcChatServerOwnedFieldsHook,
    validateEventContentAndCoerce,
    // Reject user writes into the account-delegation namespace (streams or
    // delegation/* types) before the stream permission check.
    delegationEventsWriteGuardHook,
    // Auto-provision the six reserved :_cmc:* parents on first CMC op
    // for users who pre-date the CMC deploy. Idempotent. Must fire
    // BEFORE verifyCanCreateEventsOnStream so the stream check finds
    // the just-created reserved tree.
    cmcEnsureReservedParentsHook,
    verifyCanCreateEventsOnStream,
    checkEventQuotasForCreate,
    cmcInternalWriteGuard,
    // Before the member access gate, which takes a lock and a budget.
    cmcPeerHostGateHook,
    cmcMemberRevokeWriteGuard,
    cmcContentValidationHook,
    cmcMembershipOfferHook,
    cmcMemberAccessServerOwnedFieldsHook,
    cmcMemberAccessGateHook,
    // Every step from the gate to the dispatch settles the gate's lock and
    // mint token when it fails (settleMemberMintOnFailure above).
    ...[
      cmcAcceptAccessGateHook,
      cmcRevokeAccessGateHook,
      // After the gate, so a refused write is never stamped; before the store.
      cmcAcceptStampingHook,
      cmcCapabilityMintHook,
      cmcInboxWriteHook,
      cmcCounterpartyFromStampingHook,
      cmcCounterpartyFeatureGateHook,
      cmcCapabilityResponseHook,
      // AFTER the validating hooks above, so they judge the record as sent and
      // a rejected write has nothing to strip; BEFORE createEvent, so the store
      // computes integrity over the stripped content and the create response
      // returns the same row a later events.getOne will.
      cmcCredentialStashHook,
      detectAccountStream,
      validateAccountStreamForCreate,
      validateAccountStreamContent,
      handleSeries,
      claimAccountFieldForCreate,
      settlingAccountFieldClaim(createEvent),
      // Post-stamp: AFTER createEvent assigns event.id, copy it
      // onto the capability access's clientData.cmc.requestEventId. Must
      // run after createEvent (which generates id) and before
      // cmcDispatchMiddleware (which doesn't depend on this stamp).
      cmcCapabilityPostCreateHook,
      addIntegrityToContext,
      notify,
      // Settles them itself once the mint settled; wrapped for a throw
      // before that.
      cmcDispatchMiddleware,
    ].map(settleMemberMintOnFailure),
    cmcChatResultForReader
  );

  // The write responses, like the reads: a counterparty access gets a chat's
  // `sentBy` in the shape the group forwards (a patient's back-channel holds
  // `contribute` on the group's chat stream, where the group's copy keeps the
  // member's account).
  function cmcChatResultForReader (context: MethodContext, params: unknown, result: { event?: WireEvent }, next: MethodNext) {
    if (result?.event != null) result.event = cmc.chatEventForReader(context.access, result.event);
    next();
  }

  // CMC retry-loop bootstrap. Enabled by default (`cmc.retryLoop.enabled`);
  // runs only in the loop worker: the API worker the master designates with
  // `PRYV_CMC_LOOP_WORKER` (the replacement of a crashed one takes over), else
  // cluster worker 1 or a standalone process.
  cmcRetryLoop = cmc.startRetryLoopIfEnabled({
    config,
    mall: backgroundMallForCmc,
    selfIdentityFor: cmcSelfIdentityFor,
    verifyCounterparty: cmcCounterpartyVerifier(),
    confirmGrant: cmcGrantConfirmer(),
    peerPolicy: cmcPeerPolicy(),
    memberAccountOf: cmcMemberAccountOf,
    lineageOf: delegationLineageOf,
    relationshipExists: delegationRelationshipExists,
    primaryEmailProved: cmcPrimaryEmailProved,
    memberSweep: cmcMemberSweep,
    deletionOutbox: getDeletionNoticesLocal,
    // A retried incoming accept takes the single-use link's claim.
    claimAccept: claimSingleUseAccept,
    // No request here to name the account: its username is looked up.
    notifyEventChanged: notifierByUserId(notifyStoredEventChange, (userId: string) => usersRepository.getUsernameForUserId(userId)),
    fetch: peerFetch,
    logger: getLogger('cmc:retry-loop'),
    // Accounts with an erasure in progress (or stopped half way) are skipped:
    // their writes are refused, so their queued work would be replayed on
    // every tick.
    userIdsProvider: cmcLoopUserIds,
  }) as CmcRetryLoopHandle;
  // The schedulers drain at shutdown (an in-flight tick finishes, no new one
  // starts).
  if (cmcRetryLoop != null) onWorkerStop('cmc-retry-loop', stopCmcRetryLoop);

  function applyPrerequisitesForCreation (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    // Invariant: the params-validation step landed params on context.newEvent.
    const event = context.newEvent!;
    // default time is now
    event.time ??= timestamp.now();
    context.initTrackingProperties(event);
    context.newEvent = event;
    next();
  }
  async function verifyCanCreateEventsOnStream (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    // Invariant: newEvent (with streamIds, schema-required) landed earlier.
    for (const streamId of context.newEvent!.streamIds!) {
      // refuse if any context is not accessible
      if (!(await context.access.canCreateEventsOnStream(streamId))) {
        return next(errors.forbidden());
      }
    }
    next();
  }

  // ---- Account stream middleware (simplified: no active/unique markers) ----

  /**
   * Detect if event belongs to an account stream. Sets context flags
   * used by subsequent account middleware (shared by create and update).
   */
  function detectAccountStream (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    const allAccountStreamIds = Object.keys(accountStreams.accountMap);
    const streamIds = context.newEvent?.streamIds || [];
    const oldStreamIds = (context.oldEvent ? context.oldEvent.streamIds : []) ?? [];
    context.accountStreamIds = allAccountStreamIds.filter((id: string) => streamIds.includes(id));
    context.oldAccountStreamIds = allAccountStreamIds.filter((id: string) => oldStreamIds.includes(id));
    context.doesEventBelongToAccountStream =
      context.accountStreamIds.length > 0 || context.oldAccountStreamIds.length > 0;
    next();
  }

  /**
   * Validate account stream constraints for event creation:
   * - Only one account stream ID per event, and no other stream next to it
   * - Stream must be editable
   * - Never the primary email (account.update only)
   */
  function validateAccountStreamForCreate (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    if (!context.doesEventBelongToAccountStream) return next();
    // Invariant: detectAccountStream ran earlier in this chain.
    const accountStreamIds = context.accountStreamIds!;
    if (accountStreamIds.length > 1) {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenMultipleAccountStreams],
        { streamIds: accountStreamIds }
      ));
    }
    // An account event is the field's value: it belongs to its account stream
    // only. Next to another stream it would be stored as an ordinary event
    // while the platform index records it as the field's value.
    const streamIds = context.newEvent!.streamIds ?? [];
    if (streamIds.length > 1) {
      return next(errors.invalidOperation(ACCOUNT_EVENT_SINGLE_STREAM_MESSAGE, { streamIds }));
    }
    context.accountStreamId = accountStreamIds[0];
    const streamConfig = accountStreams.accountMap[context.accountStreamId];
    if (!streamConfig?.isEditable) {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenAccountEventModification],
        { streamId: context.accountStreamId }
      ));
    }
    context.systemStream = streamConfig;
    context.accountStreamIdWithoutPrefix =
      accountStreams.toFieldName(context.accountStreamId);
    // The primary email carries account-wide coordination (platform uniqueness,
    // the :_emails: container lockstep, the verification lifecycle, format
    // validation and personal-token-only authorization) that only account.update
    // performs. Refuse writing it through the events API so that path stays the
    // single coordinated writer; reads are unaffected.
    if (context.accountStreamIdWithoutPrefix === 'email') {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenAccountEmailEvent],
        { streamId: context.accountStreamId }
      ));
    }
    next();
  }

  /**
   * Validate account stream constraints for event update:
   * - Cannot add multiple account stream IDs, nor set other streams next to one
   * - Cannot change from one account stream to another
   * - Stream must be editable
   * - Never the primary email (account.update only)
   */
  function validateAccountStreamForUpdate (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    if (!context.doesEventBelongToAccountStream) return next();
    // Invariant: detectAccountStream ran earlier in this chain.
    const accountStreamIds = context.accountStreamIds!;
    const oldAccountStreamIds = context.oldAccountStreamIds!;
    const activeStreamIds = accountStreamIds.length > 0
      ? accountStreamIds
      : oldAccountStreamIds;
    if (activeStreamIds.length > 1) {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenMultipleAccountStreams],
        { streamIds: activeStreamIds }
      ));
    }
    // Same rule as at creation for the stream ids this update sets: an account
    // stream cannot be added next to other streams (nor other streams next to
    // it). Events stored that way earlier stay updatable when the update
    // leaves their stream ids alone.
    const newStreamIds = context.newEvent!.streamIds ?? [];
    if (params.update?.streamIds != null && accountStreamIds.length > 0 && newStreamIds.length > 1) {
      return next(errors.invalidOperation(ACCOUNT_EVENT_SINGLE_STREAM_MESSAGE, { streamIds: newStreamIds }));
    }
    // Cannot change the account stream of an event
    if (oldAccountStreamIds.length > 0 && accountStreamIds.length > 0) {
      if (oldAccountStreamIds[0] !== accountStreamIds[0]) {
        return next(errors.invalidOperation(
          ErrorMessages[ErrorIds.ForbiddenToChangeAccountStreamId]
        ));
      }
    }
    context.accountStreamId = activeStreamIds[0];
    const streamConfig = accountStreams.accountMap[context.accountStreamId];
    if (!streamConfig?.isEditable) {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenAccountEventModification],
        { streamId: context.accountStreamId }
      ));
    }
    context.systemStream = streamConfig;
    context.accountStreamIdWithoutPrefix =
      accountStreams.toFieldName(context.accountStreamId);
    // See validateAccountStreamForCreate: the primary email is coordinated only
    // by account.update; refuse an events-API write (this also covers moving an
    // event INTO the email stream, since detectAccountStream sets the new id).
    if (context.accountStreamIdWithoutPrefix === 'email') {
      return next(errors.invalidOperation(
        ErrorMessages[ErrorIds.ForbiddenAccountEmailEvent],
        { streamId: context.accountStreamId }
      ));
    }
    next();
  }

  /**
   * Account field value of an account event (indexed or not): stamps the server time when this
   * call sets the value, refuses a content that is not a string or a number, and checks a value
   * this call sets against the field's rules (accountFieldValueProblem).
   */
  function validateAccountStreamContent (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    if (!context.doesEventBelongToAccountStream) return next();
    if (context.newEvent == null) return next();
    const setsContent = params.update == null || params.update.content !== undefined;
    // The field's value carries the server time: a client `time` would date
    // the field (and its `modified`) back or forward. Only for an event that
    // is the field's value (its one stream), when this call sets the value.
    if (setsContent && context.newEvent.streamIds?.length === 1 && context.accountStreamId != null &&
        context.newEvent.streamIds[0] === context.accountStreamId) {
      context.newEvent.time = timestamp.now();
    }
    if (context.newEvent.content == null) return next();
    const contentType = typeof context.newEvent.content;
    const accepted = ['number', 'string', 'undefined'];
    if (!accepted.includes(contentType)) {
      return next(errors.invalidParametersFormat(
        ErrorMessages.IndexedParameterInvalidFormat || "The event content's format is invalid.",
        params
      ));
    }
    // The value follows the field's own rules, whatever event type was sent
    // (the account store ignores it): the ones account.update and the
    // registration apply. Checked when this call sets it, so a value stored
    // before these rules does not block an update of other properties.
    if (!setsContent) return next();
    const problem = accountFieldValueProblem(context.accountStreamIdWithoutPrefix, context.systemStream, context.newEvent.content);
    if (problem != null) {
      return next(errors.invalidParametersFormat("The event content's format is invalid.", [{ param: 'content', message: problem }]));
    }
    next();
  }

  /**
   * Indexed account field (platform index): claim the new value before the
   * event is written, so a unique value owned by another account refuses the
   * write. The previous value is released only once the write succeeded, and
   * the claim is undone when it failed (settleAccountFieldClaim).
   */
  async function claimAccountFieldForCreate (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    if (!context.doesEventBelongToAccountStream) return next();
    // Invariant: validateAccountStreamForCreate ran earlier in this chain.
    if (!context.systemStream!.isIndexed) return next();
    try {
      const field = context.accountStreamIdWithoutPrefix!;
      await claimAccountField(context, await usersRepository.getOnePropertyValue(context.user.id, field));
    } catch (err) {
      return next(err);
    }
    next();
  }

  async function claimAccountFieldForUpdate (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    if (!context.doesEventBelongToAccountStream) return next();
    // Invariant: validateAccountStreamForUpdate ran earlier in this chain.
    if (!context.systemStream!.isIndexed) return next();
    try {
      await claimAccountField(context, context.oldEvent?.content);
    } catch (err) {
      return next(err);
    }
    next();
  }

  async function claimAccountField (context: MethodContext, previousValue: unknown) {
    const field = context.accountStreamIdWithoutPrefix!;
    const isUnique = context.systemStream!.isUnique === true;
    const value = context.newEvent!.content;
    // A unique value is indexed as a string (the stored token is computed from it).
    if (!isUnique || value != null) {
      await platform.updateUser(context.user.username, [{
        action: 'create',
        key: field,
        value: isUnique ? String(value) : value,
        isUnique,
        isActive: true
      }]);
    }
    context.accountFieldClaim = { field, value, previousValue, isUnique };
  }

  /**
   * After the event write: on success release the previous unique value; on
   * failure undo the claim (release the new unique value, or restore the
   * previous indexed one). Errors are logged, never thrown: the answer is
   * decided by the write.
   */
  async function settleAccountFieldClaim (context: MethodContext, written: boolean) {
    const claim = context.accountFieldClaim;
    if (claim == null) return;
    delete context.accountFieldClaim;
    const { field, value, previousValue, isUnique } = claim;
    const username = context.user.username;
    try {
      // The value the account no longer holds: the previous one after a write,
      // the claimed one after a failure. Kept when both are the same value.
      const released = written ? previousValue : value;
      const kept = written ? value : previousValue;
      if (isUnique) {
        if (released != null && (kept == null || String(released) !== String(kept))) {
          await platform.releaseUserUniqueValue(username, field, String(released));
        }
      } else if (!written) {
        // Back to the previous indexed value, or none.
        await platform.updateUser(username, [previousValue != null
          ? { action: 'create', key: field, value: previousValue, isUnique: false, isActive: true }
          : { action: 'delete', key: field, value, isUnique: false, isActive: true }]);
      }
    } catch (err) {
      logger.warn(`account field "${field}": platform index not settled after the event write (${written ? 'release previous value' : 'undo claim'}): ${(err as Error).message}`);
    }
  }

  // Runs `step` (the event write) and settles the account-field claim with its outcome.
  function settlingAccountFieldClaim<P, R> (step: (context: MethodContext, params: P, result: R, next: MethodNext) => unknown) {
    return function (context: MethodContext, params: P, result: R, next: MethodNext) {
      if (context.accountFieldClaim == null) return step(context, params, result, next);
      return step(context, params, result, (err?: unknown) => {
        settleAccountFieldClaim(context, err == null).then(() => next(err as Error));
      });
    };
  }

  function handleSeries (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    // Invariant: newEvent (with type, schema-required) landed earlier.
    const newEvent = context.newEvent!;
    if (isSeriesType(newEvent.type!)) {
      try {
        newEvent.content = createSeriesEventContent(context);
      } catch (err) {
        return next(err);
      }
      // As long as there is no data, event duration is considered to be 0.
      newEvent.duration = 0;
    }
    next();
  }
  async function createEvent (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    // Upload descriptors come from the method context only (landed by the
    // REST multipart route); a `files` key in the params is never used.
    delete params.files;
    const files = takeUploadedFiles(context);
    let newEvent: Record<string, unknown> | null = null;
    if (files.length > 0) {
      let attachmentItems: AttachmentItem[];
      try {
        attachmentItems = await openAttachmentItems(files);
      } catch (err) {
        if (err instanceof APIError) { return next(err); }
        return next(errors.unexpectedError(err));
      }
      try {
        newEvent = await mall.events.createWithAttachments(context.user.id, context.newEvent, attachmentItems);
        newEvent!.attachments = setFileReadToken(context.access, (newEvent as { attachments?: Array<{ id: string; readToken?: string }> }).attachments);
      } catch (err) {
        closeAttachmentItems(attachmentItems);
        if (err instanceof APIError) { return next(err); }
        return next(errors.unexpectedError(err));
      }
    } else {
      try {
        newEvent = await mall.events.create(context.user.id, context.newEvent);
      } catch (err) {
        if (err instanceof APIError) { return next(err); }
        return next(errors.unexpectedError(err));
      }
    }
    result.event = newEvent as WireEvent;
    if (isHeldLocally(result.event.streamIds)) quotaAdded(context.user.id!, { events: 1, attachmentBytes: totalSize(result.event.attachments ?? []) });
    if (files.length > 0) await adjustAttachedFiles(context, totalSize(result.event.attachments ?? []), 'events.create');
    return next();
  }
  /**
   * The content of a new series event, from its type in the event-types dictionary: the element
   * type, the fields and the required fields.
   */
  function createSeriesEventContent (context: MethodContext) {
    const seriesTypeName = context.newEvent!.type;
    const eventType = typeRepo.lookup(seriesTypeName);
    // assert: Type is a series type, so this should be always true:
    assert.ok(eventType.isSeries());
    return {
      elementType: eventType.elementTypeName(),
      fields: eventType.fields(),
      required: eventType.requiredFields()
    };
  }
  function addIntegrityToContext (context: MethodContext, params: EventsCreateParams, result: EventsCreateResult, next: MethodNext) {
    if (result?.event?.integrity != null) {
      context.auditIntegrityPayload = {
        key: integrity.events.key(result.event),
        integrity: result.event.integrity
      };
      if (process.env.NODE_ENV === 'test' &&
                integrity.events.isActive) {
        // double check integrity when running tests only
        if (result.event.integrity !== integrity.events.hash(result.event)) {
          return next(new Error('integrity mismatch' + JSON.stringify(result.event)));
        }
      }
    }
    next();
  }

  // -------------------------------------------------------------------- UPDATE

  api.register(
    'events.update',
    commonFns.getParamsValidation(methodsSchema.update.params),
    commonFns.catchForbiddenUpdate(eventSchema('update'),
      () => getUpdates().ignoreProtectedFields, logger),
    canonicalizeEventStreamIds,
    refuseHiddenEventWrites,
    normalizeStreamIdAndStreamIds,
    applyPrerequisitesForUpdate,
    // after the prerequisites, which is what loads the event being updated
    checkEventSizesForUpdate,
    checkEventQuotasForUpdate,
    delegationEventsUpdateGuardHook,
    // a type changed into one a delegation-derived token may not create
    delegationDelegatedGrantGuardHook,
    // an accept keeps its server-stamped `approvedBy` across content updates
    cmcAcceptPreserveHook,
    // judges the merged event, so an update that keeps or sets a gated type is refused
    cmcCounterpartyFeatureGateHook,
    sharedSecretsUpdateGuard,
    emailsUpdateGuard,
    validateEventContentAndCoerce,
    cmcPeerHostGateHook,
    cmcEventUpdateGuard,
    detectAccountStream,
    validateAccountStreamForUpdate,
    validateAccountStreamContent,
    claimAccountFieldForUpdate,
    settlingAccountFieldClaim(updateEvent),
    addIntegrityToContext,
    notify,
    cmcChatResultForReader
  );

  async function applyPrerequisitesForUpdate (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    // Invariant: the params-validation step landed params on context.newEvent.
    const eventUpdate = context.newEvent!;
    context.updateTrackingProperties(eventUpdate);
    let event;
    try {
      event = await mall.events.getOne(context.user.id, params.id);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (!event) {
      return next(errors.unknownResource('event', params.id));
    }
    // 0. a deletion record or an event hidden from this access
    const refusal = await refusalForWriteById(context, event, params.id);
    if (refusal != null) { return next(refusal); }
    // 1. the access may update events on at least one of the stored streamIds
    let canUpdateEvent = false;
    for (let i = 0; i < event.streamIds.length; i++) {
      if (await context.access.canUpdateEventsOnStream(event.streamIds[i])) {
        canUpdateEvent = true;
        break;
      }
    }
    if (!canUpdateEvent) { return next(errors.forbidden()); }
    if (hasStreamIdsModification(eventUpdate)) {
      // 2. check that streams we add have contribute access
      const streamIdsToAdd = eventUpdate.streamIds!.filter((id: string) => !event.streamIds.includes(id));
      for (const streamIdToAdd of streamIdsToAdd) {
        if (!(await context.access.canUpdateEventsOnStream(streamIdToAdd))) {
          return next(errors.forbidden());
        }
      }
      // 3. check that streams we remove have contribute access
      // streamsToRemove = event.streamIds - eventUpdate.streamIds
      const streamIdsToRemove = event.streamIds.filter((id: string) => !eventUpdate.streamIds!.includes(id));
      for (const streamIdToRemove of streamIdsToRemove) {
        if (!(await context.access.canUpdateEventsOnStream(streamIdToRemove))) {
          return next(errors.forbidden());
        }
      }
    }
    const updatedEventType = eventUpdate.type;
    if (updatedEventType != null) {
      const currentEventType = event.type;
      const isCurrentEventTypeSeries = isSeriesType(currentEventType);
      const isUpdatedEventTypeSeries = isSeriesType(updatedEventType);
      if (!typeRepo.isKnown(updatedEventType) && isUpdatedEventTypeSeries) {
        return next(errors.invalidEventType(updatedEventType)); // We forbid the 'series' prefix for these free types.
      }
      if ((isCurrentEventTypeSeries && !isUpdatedEventTypeSeries) ||
                (!isCurrentEventTypeSeries && isUpdatedEventTypeSeries)) {
        return next(errors.invalidOperation('Normal events cannot be updated to HF-events and vice versa.'));
      }
    }
    context.oldEvent = structuredClone(event);
    context.newEvent = Object.assign(event, eventUpdate);
    // clientData key-map handling
    if (eventUpdate.clientData != null) {
      context.newEvent!.clientData = mergeClientDataMap(context.oldEvent!.clientData, eventUpdate.clientData);
    }
    next();
    function hasStreamIdsModification (event: { streamIds?: string[] }) {
      return event.streamIds != null;
    }
  }
  async function updateEvent (context: MethodContext, params: EventsUpdateParams, result: EventsUpdateResult, next: MethodNext) {
    // Upload descriptors come from the method context only (landed by the
    // REST multipart route); a `files` key in the params is never used.
    delete params.files;
    const files = takeUploadedFiles(context);
    let attachmentItems: AttachmentItem[] = [];
    try {
      // Invariant: applyPrerequisitesForUpdate landed the merged event.
      const newEvent = context.newEvent!;
      if (files.length > 0) {
        attachmentItems = await openAttachmentItems(files);
        for (const attachmentItem of attachmentItems) {
          // the engine writes the attachments column; the merge below reads it back
          await mall.events.addAttachment(context.user.id, newEvent.id!, attachmentItem);
          if (isHeldLocally(context.oldEvent!.streamIds)) quotaAdded(context.user.id!, { attachmentBytes: attachmentItem.size });
        }
        await adjustAttachedFiles(context, totalSize(attachmentItems), 'events.update');
      }
      // -- write the update onto the event as stored now (a server stamp
      // written since this request read the event is kept), saving tracking
      // properties and recalculating integrity
      const read = context.oldEvent!;
      const clientDataUpdate = params.update?.clientData;
      const updatedEvent = await mall.events.updateWithMerge(context.user.id, newEvent.id!,
        (stored: WireEvent) => mergeOntoStored(stored, read, newEvent, clientDataUpdate));

      updatedEvent.attachments = setFileReadToken(context.access, updatedEvent.attachments);
      result.event = updatedEvent;
      next();
    } catch (e) {
      closeAttachmentItems(attachmentItems);
      next(e);
    }
  }
  function notify (context: MethodContext, params: EventsAnyParams, result: EventsAnyResult, next: MethodNext) {
    // notify is called by create, update and delete
    // depending on the case the event properties will be found in context or event
    const notifiedEvent = context.event || result.event;
    // The coarse signal, then the scoped one carrying the changed event's
    // matchable fields (a shared-secret item redacted: on a delete,
    // `context.event` is the stored pending row with its secret). The writes
    // the core makes itself go through the same helper.
    // An update also names the event as it was, so a scope it leaves is told.
    const previous = (params as { update?: unknown }).update != null ? context.oldEvent as NotifiedEvent | undefined : undefined;
    notifyEventChange(context.user.username, (notifiedEvent ?? result.eventDeletion) as NotifiedEvent | null | undefined,
      result.eventDeletion != null ? 'delete' : 'change', previous);
    if (notifiedEvent != null && isSeriesEvent(notifiedEvent)) {
      const isDelete = !!result.eventDeletion;
      // if event is a deletion 'id' is given by result.eventDeletion
      // Invariant: a series notification always carries the event or its deletion.
      const updatedEventId = { id: (isDelete ? result.eventDeletion! : notifiedEvent).id };
      const subject = isDelete
        ? pubsub.SERIES_DELETE_EVENTID_USERNAME
        : pubsub.SERIES_UPDATE_EVENTID_USERNAME;
      const payload = {
        username: context.user.username,
        event: updatedEventId
      };
      pubsub.series.emit(subject, payload);
    }
    function isSeriesEvent (event: { type?: string }) {
      return event != null && typeof event.type === 'string' && event.type.startsWith('series:');
    }
    next();
  }
  /** Whether an access may be told that a stream exists: it lists it or creates events in it. */
  async function mayNameComputableStream (access: MethodContext['access'], streamId: string): Promise<boolean> {
    if (access == null) return false;
    return (await access.canListStream(streamId)) || (await access.canCreateEventsOnStream(streamId));
  }
  async function normalizeStreamIdAndStreamIds (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    // Invariant: on events.update the schema requires params.update.
    const event = isEventsUpdateMethod() ? params.update! : params;
    // remove double entries from streamIds
    if (event.streamIds != null && event.streamIds.length > 1) {
      event.streamIds = [...new Set(event.streamIds)];
    }
    // Each stream id is resolved against the whole tree below: bound them.
    const { maxStreamIds } = readStreamLimits((key: string) => config.get(key));
    if (maxStreamIds > 0 && event.streamIds != null && event.streamIds.length > maxStreamIds) {
      return next(errors.invalidParametersFormat(
        `Invalid parameters: an event may have at most ${maxStreamIds} distinct streamIds (limits.events.maxStreamIds).`,
        { streamIds: event.streamIds.length }));
    }
    // Canonicalise store-prefixed ids (`:local:<id>`, `:account::system:<f>`,
    // ...) so every guard downstream judges the stream the event actually lands
    // on, not the alias (belt: canonicalizeEventStreamIds already ran first).
    // An id that routes to the account store must be a known account stream
    // id: a bare field through `:account:<f>` has no canonical spelling and
    // would reach the account store around the account-field guards.
    if (Array.isArray(event.streamIds)) {
      event.streamIds = event.streamIds.map((s: string) => (typeof s === 'string' ? storeDataUtils.canonicalStreamId(s) : s));
      const unknownAccount = event.streamIds.filter((s: string) =>
        typeof s === 'string' &&
        storeDataUtils.parseStoreIdAndStoreItemId(s)[0] === storeDataUtils.AccountStoreId &&
        accountStreams.toFieldName(s) === s);
      if (unknownAccount.length > 0) {
        return next(errors.unknownReferencedResource('stream', 'streamIds', unknownAccount));
      }
    }
    // using context.newEvent now - not params
    context.newEvent = event;
    // used only in the events creation and update
    if (event.streamIds != null && event.streamIds.length > 0) {
      const streamIdsNotFoundList: string[] = [];
      const streamIdsTrashed: string[] = [];
      // A reserved CMC stream (e.g. `:_cmc:inbox`) removed after the plugin's
      // per-process memo said the tree exists: recreated once, read again
      // (never for an account that is gone or being erased).
      const recoverReservedStream = cmc.reservedStreamRecovery(cmcReservedRecoveryDeps(mall, logger), context.user.id);
      for (const fullStreamId of event.streamIds) {
        const [storeId, streamId] = storeDataUtils.parseStoreIdAndStoreItemId(fullStreamId);
        // A managed stream withheld from this access is answered as an
        // absent one, whether it exists or not (no existence oracle).
        if (typeof context.access?.isManagedStreamWithheld === 'function' && await context.access.isManagedStreamWithheld(fullStreamId)) {
          streamIdsNotFoundList.push(streamId);
          continue;
        }
        let stream = await context.streamForStreamId(streamId, storeId);
        if (!stream && storeId === storeDataUtils.LocalStoreId && await recoverReservedStream(streamId)) {
          stream = await context.streamForStreamId(streamId, storeId);
        }
        if (!stream) {
          streamIdsNotFoundList.push(streamId);
        } else if (storeId === storeDataUtils.LocalStoreId && isComputableStreamId(fullStreamId) &&
                   !(await mayNameComputableStream(context.access, fullStreamId))) {
          // A stream id a caller can compute (a CMC channel, named after a
          // counterparty) that this access can neither read nor write to is
          // answered as an absent one: a later refusal would tell that it
          // exists.
          streamIdsNotFoundList.push(streamId);
        } else if (stream.trashed) {
          streamIdsTrashed.push(streamId);
        }
      }
      if (streamIdsNotFoundList.length > 0) {
        return next(errors.unknownReferencedResource('stream', 'streamIds', streamIdsNotFoundList));
      }
      if (streamIdsTrashed.length > 0) {
        return next(errors.invalidOperation('The referenced streams "' + streamIdsTrashed + '" are trashed.', { trashedReference: 'streamIds' }));
      }
    }
    next();
    function isEventsUpdateMethod () {
      return params.update != null;
    }
  }
  /**
   * Validates `context.newEvent`'s content against its type when the type is known; the content
   * is checked as given, nothing is coerced. An unknown type is accepted as a free type, except a
   * `series:` one (`invalid-event-type`) and except while the event-types dictionary has never
   * loaded (`invalid-operation`). A known series type refuses any content (it is server-set).
   */
  async function validateEventContentAndCoerce (context: MethodContext, params: EventsCreateOrUpdateParams, result: EventsCreateOrUpdateResult, next: MethodNext) {
    // Invariant: newEvent landed by the params-validation step.
    const type = context.newEvent!.type!;
    // Unknown types can just be created as normal events.
    if (!typeRepo.isKnown(type)) {
      // We forbid the 'series' prefix for these free types.
      if (isSeriesType(type)) { return next(errors.invalidEventType(type)); }
      // Fail closed while the published dictionary has never loaded: an unknown
      // type here may in fact be a published type we simply could not fetch, so
      // accepting it would store content that should have been validated. Refuse
      // rather than under-validate silently until the dictionary is available.
      if (typeRepo.isDegraded()) {
        return next(errors.invalidOperation(
          'Event type "' + type + '" cannot be validated: the event-types dictionary is unavailable. ' +
          'The core is running on its embedded fallback and refuses unknown types until the dictionary loads.',
          { type }));
      }
      // Dictionary is loaded: an unknown type is a genuinely new free type; accept.
      return next();
    }
    // assert: `type` is known
    if (isSeriesType(type)) {
      // A series event's content is set by the server: refused on create and on update.
      if (isCreateSeriesAndHasContent(params) ||
                isUpdateSeriesAndHasContent(params)) {
        return next(errors.invalidParametersFormat("The event content's format is invalid.", 'Events of type High-frequency have a read-only content'));
      }
      return next();
    }
    try {
      await typeRepo.validate(context.newEvent);
      next();
    } catch (err) {
      next(errors.invalidParametersFormat("The event content's format is invalid.", err));
    }
    function isCreateSeriesAndHasContent (params: { type?: string; content?: unknown }) {
      return params.content != null;
    }
    function isUpdateSeriesAndHasContent (params: { update?: { content?: unknown } }) {
      return params.update != null && params.update.content != null;
    }
  }
  // DELETION

  api.register(
    'events.delete',
    commonFns.getParamsValidation(methodsSchema.del.params),
    checkEventForDelete,
    cmcEventDeleteGuard,
    sharedSecretsDeleteGuard,
    emailsDeleteGuard,
    blockAccountEventDeletion,
    delegationEventsDeleteGuardHook,
    function (context: MethodContext, params: EventsDeleteParams, result: EventsDeleteResult, next: MethodNext) {
      // Invariant: checkEventForDelete landed context.oldEvent.
      if (!context.oldEvent!.trashed) {
        // move to trash
        flagAsTrashed(context, params, result, next);
      } else {
        // actually delete
        deleteWithData(context, params, result, next);
      }
    },
    redactSharedSecretResult,
    cmcChatResultForReader,
    notify
  );

  /**
   * A shared-secret item is returned like any read of one: no secret, no
   * signature value, no key hash, no integrity. On a discard the content is
   * already scrubbed of the first two; the step also covers the lost race,
   * where the result is the item re-read from the store.
   */
  function redactSharedSecretResult (context: MethodContext, params: EventsDeleteParams, result: EventsDeleteResult, next: MethodNext) {
    if (result?.event != null) result.event = sharedSecrets.redactForRead(result.event);
    next();
  }

  /**
   * Block deletion of account events (system stream events).
   * Account events represent current field values and cannot be deleted through the API.
   */
  function blockAccountEventDeletion (context: MethodContext, params: EventsDeleteParams, result: EventsDeleteResult, next: MethodNext) {
    const event = context.oldEvent;
    if (!Array.isArray(event?.streamIds)) return next();
    for (const streamId of event.streamIds) {
      // Judged by the store the id routes to, whatever its spelling.
      if (typeof streamId === 'string' &&
          storeDataUtils.parseStoreIdAndStoreItemId(storeDataUtils.canonicalStreamId(streamId))[0] === storeDataUtils.AccountStoreId) {
        return next(errors.invalidOperation('Account events cannot be deleted.'));
      }
    }
    next();
  }
  async function flagAsTrashed (context: MethodContext, params: EventsDeleteParams, result: EventsDeleteResult, next: MethodNext) {
    // Invariant: checkEventForDelete landed context.oldEvent.
    const newEvent = structuredClone(context.oldEvent!);
    newEvent.trashed = true;
    context.updateTrackingProperties(newEvent);
    // Discarding a shared secret scrubs its payload; a version row would
    // preserve the very thing being removed, so history is skipped for it. And
    // the trash is a compare-and-set on "still untrashed": a delete racing a
    // concurrent retrieve must not overwrite a consume with a discard; the
    // loser re-reads and returns whatever the winner left.
    const isSharedSecret = sharedSecrets.touchesNamespace(context.oldEvent);
    // Otherwise the trash flag goes onto the event as stored now, so a server
    // stamp written since the read is kept.
    let updatedEvent = isSharedSecret
      ? await mall.events.update(context.user.id, newEvent,
        undefined, { skipVersioning: true, onlyIfNotTrashed: true })
      : await mall.events.updateWithMerge(context.user.id, newEvent.id!, (stored: WireEvent) =>
        ({ ...stored, trashed: true, modified: newEvent.modified, modifiedBy: newEvent.modifiedBy }));
    if (isSharedSecret && updatedEvent == null) {
      // A concurrent retrieve consumed it first; report that terminal state.
      updatedEvent = await mall.events.getOne(context.user.id, context.oldEvent!.id!);
    }
    result.event = updatedEvent as WireEvent;
    result.event!.attachments = setFileReadToken(context.access, result.event!.attachments as Array<{ id: string; readToken?: string }> | undefined);
    next();
  }
  async function deleteWithData (context: MethodContext, params: EventsDeleteParams, result: EventsDeleteResult, next: MethodNext) {
    try {
      await mall.events.delete(context.user.id, context.oldEvent);
      result.eventDeletion = { id: params.id };
    } catch (err) {
      return next(err);
    }
    // The event is gone: its files leave the figure (nothing read or written
    // for an event without one; never below 0, the stored figure may be stale
    // until the storage-size job's next pass).
    await adjustAttachedFiles(context, -getTotalAttachmentsSize(context.event!.attachments), 'events.delete');
    next();
  }
  function getTotalAttachmentsSize (attachments: Array<{ size?: number }> | undefined) {
    if (attachments == null) {
      return 0;
    }
    return attachments.reduce((evtTotal: number, att) => evtTotal + (att.size ?? 0), 0);
  }

  // Removing an attachment changes the event: it passes the refusals of
  // events.delete (CMC inbox / internal / member records, emails container,
  // account events, delegation namespace). For shared-secret items, whose
  // delete guard is a lifecycle transition rather than a refusal, the update
  // guard applies: an item cannot be modified.
  api.register(
    'events.deleteAttachment',
    commonFns.getParamsValidation(methodsSchema.deleteAttachment.params),
    checkEventForDelete,
    cmcEventDeleteGuard,
    sharedSecretsUpdateGuard,
    emailsDeleteGuard,
    blockAccountEventDeletion,
    delegationEventsDeleteGuardHook,
    deleteAttachment,
    cmcChatResultForReader
  );

  async function deleteAttachment (context: MethodContext, params: EventsDeleteAttachmentParams, result: EventsDeleteAttachmentResult, next: MethodNext) {
    // Invariant: checkEventForDelete landed context.event (with attachments
    // when the fileId can match).
    const event = context.event!;
    const attIndex = getAttachmentIndex(event.attachments!, params.fileId);
    if (attIndex === -1) {
      return next(errors.unknownResource('attachment', params.fileId));
    }
    const deletedAtt = event.attachments![attIndex];
    await mall.events.deleteAttachment(context.user.id, event.id!, params.fileId);

    // update tracking properties on the event as stored now
    const newEvent = await mall.events.updateWithMerge(context.user.id, event.id!, (stored: WireEvent) => {
      const next = { ...stored };
      context.updateTrackingProperties(next);
      return next;
    });

    result.event = newEvent;
    result.event!.attachments = setFileReadToken(context.access, result.event!.attachments as Array<{ id: string; readToken?: string }> | undefined);
    // approximately update account storage size (never below 0, as events.delete)
    await adjustAttachedFiles(context, -(deletedAtt.size ?? 0), 'events.deleteAttachment');
    // Coarse and scoped, as every other events write of this file.
    notifyEventChange(context.user.username, newEvent as NotifiedEvent, 'change');
    next();
  }
  /**
   * The refusal for a write by id (events.update, events.delete,
   * events.deleteAttachment) on a stored event, before any permission rule:
   * a deletion record (it keeps no streams) is unknown; an event of a hidden
   * region (the account-delegation or the CMC plugin-internal subtree, whether
   * the plugin is active or not) is unknown to every
   * access, personal included, as events.getOne answers it (the plugins' write guards
   * keep their own refusals for the events the caller can see: the
   * delegation namespace root, the CMC inbox, member records); and an event
   * hidden from the access (a stream withholds reading, or it is outside the
   * access's forced streams) is refused as events.getOne refuses it, whatever
   * its other streams grant. Null when the write goes on to its own checks.
   * An id a caller can compute (a CMC relationship record) that the access
   * cannot read is unknown, as events.getOne answers it: no refusal after this
   * one (permissions, the plugins' write guards) tells such an access that the
   * event exists.
   */
  async function refusalForWriteById (context: MethodContext, event: { streamIds?: string[] | null }, id: string) {
    if (!Array.isArray(event.streamIds)) return errors.unknownResource('event', id);
    if (event.streamIds.some(isHiddenStreamId)) return errors.unknownResource('event', id);
    if (isComputableEventId(id) && !(await canReadEvent(context.access, event))) return errors.unknownResource('event', id);
    if (await isEventHiddenByGrants(context.access, event.streamIds)) return errors.forbidden();
    return null;
  }
  async function checkEventForDelete (context: MethodContext, params: EventsDeleteParams | EventsDeleteAttachmentParams, result: EventsDeleteResult | EventsDeleteAttachmentResult, next: MethodNext) {
    const eventId = params.id;
    let event;
    try {
      event = await mall.events.getOne(context.user.id, eventId);
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (event == null) {
      return next(errors.unknownResource('event', eventId));
    }
    // a deletion record or an event hidden from this access
    const refusal = await refusalForWriteById(context, event, eventId);
    if (refusal != null) { return next(refusal); }
    let canDeleteEvent = false;
    for (const streamId of event.streamIds) {
      if (await context.access.canUpdateEventsOnStream(streamId)) {
        canDeleteEvent = true;
        break;
      }
    }
    if (!canDeleteEvent) { return next(errors.forbidden()); }
    // save event from the database as an oldEvent
    context.oldEvent = event;
    // create an event object that could be modified
    context.event = structuredClone(event);
    next();
  }
  /**
   * Returns the index of the attachment with the given file id, -1 when none.
   */
  function getAttachmentIndex (attachments: Array<{ id?: string }>, fileId: string) {
    return attachments.findIndex((att) => att.id === fileId);
  }
  /**
   * Sets the file read token for each of the given event's attachments (if any) for the given
   * access.
   *
   */
  function setFileReadToken (access: { id: string; token: string }, attachments: Array<{ id: string; readToken?: string }> | undefined) {
    if (attachments == null) {
      return;
    }
    attachments.forEach(function (att) {
      att.readToken = utils.encryption.fileReadToken(att.id, access.id, access.token, getAuth().filesReadTokenSecret);
    });
    return attachments;
  }
}

/**
 * Flattens the legacy upload shape, an object whose `file` property lists the files (sent
 * without a filename; each item's `filename` is then set from its `name`), into that array.
 * Anything else is returned as is: multer's `any()` (middleware/uploads.ts) already lands an
 * array, and uploadedFilesOf treats any non-array as no upload.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- heterogeneous multer bag */
function sanitizeRequestFiles (files: any) {
  if (!files || !files.file || !Array.isArray(files.file)) {
    // assume files is already an array (or absent), nothing to do
    return files;
  }
  return files.file.map(function (item: any) {
    if (!item.filename) {
      item.filename = item.name;
    }
    return item;
  });
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Pre-storage attachment descriptor consumed by mall.events.createWithAttachments / addAttachment. */
type AttachmentItem = { fileName: string; type: string; size: number; integrity?: string; attachmentData: ReadStream };

/**
 * Returns the upload descriptors landed on the context by the REST multipart
 * route (an empty array when none) and clears them, so a context reused for
 * further calls cannot hand them on.
 */
function takeUploadedFiles (context: BaseMethodContext): UploadedFile[] {
  const files = uploadedFilesOf(context);
  delete context.uploadedFiles;
  return files;
}

function totalSize (files: Array<{ size?: number }>): number {
  return files.reduce((total, file) => total + (file.size ?? 0), 0);
}

/** The same descriptors, left on the context. */
function uploadedFilesOf (context: BaseMethodContext): UploadedFile[] {
  const files = sanitizeRequestFiles(context.uploadedFiles);
  return Array.isArray(files) ? files : [];
}

/**
 * Opens every uploaded file before anything is stored. The size is the size on
 * disk; the integrity is the one the upload storage computed while writing.
 * A file that is not an upload written by the parser refuses the whole call.
 */
async function openAttachmentItems (files: UploadedFile[]): Promise<AttachmentItem[]> {
  const items: AttachmentItem[] = [];
  try {
    for (const file of files) {
      const { stream, size } = await openUploadedFile(file);
      items.push({
        fileName: file.originalname,
        type: file.mimetype,
        size,
        integrity: file.integrity,
        attachmentData: stream
      });
    }
  } catch (err) {
    closeAttachmentItems(items);
    throw err;
  }
  return items;
}

/** Releases the file handles of attachment items a failed call did not consume. */
function closeAttachmentItems (items: AttachmentItem[]) {
  for (const item of items) item.attachmentData.destroy();
}

const ACCOUNT_EVENT_SINGLE_STREAM_MESSAGE = 'An account field event belongs to its account stream only: it cannot carry other stream ids.';
/** Longest string value of an account field written through the events API. */
const ACCOUNT_FIELD_MAX_LENGTH = 300;
/** `language` takes the values account.update accepts (schema `helpers.language`). */
const LANGUAGE_MIN_LENGTH = 1;
const LANGUAGE_MAX_LENGTH = 5;

/**
 * Why `content` cannot be the value of the account field, or null when it
 * can: a finite number, or a string within the length cap matching the
 * field's configured pattern (`regexValidation`, as at registration);
 * `language` as account.update takes it.
 */
function accountFieldValueProblem (fieldName: string | undefined, systemStream: SystemStreamConfig | undefined, content: unknown): string | null {
  if (typeof content === 'number') {
    if (fieldName === 'language') return 'The language must be a string.';
    return Number.isFinite(content) ? null : 'The value must be a finite number.';
  }
  if (typeof content !== 'string') return null; // other types are refused before
  if (fieldName === 'language') {
    if (content.length < LANGUAGE_MIN_LENGTH || content.length > LANGUAGE_MAX_LENGTH) {
      return `The language must hold ${LANGUAGE_MIN_LENGTH} to ${LANGUAGE_MAX_LENGTH} characters.`;
    }
    return null;
  }
  if (content.length > ACCOUNT_FIELD_MAX_LENGTH) {
    return `The value must hold at most ${ACCOUNT_FIELD_MAX_LENGTH} characters.`;
  }
  const pattern = systemStream?.regexValidation;
  if (typeof pattern === 'string' && !new RegExp(pattern).test(content)) {
    return `The value does not match the pattern of the "${fieldName}" field.`;
  }
  return null;
}

/** `clientData` key-map update: a null value removes the key, others are set. */
function mergeClientDataMap (clientData: Record<string, unknown> | null | undefined, update: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone(clientData || {});
  for (const [key, value] of Object.entries(update)) {
    if (value == null) {
      delete merged[key];
    } else {
      // an own entry whatever the key (`merged[key] =` would turn `__proto__`
      // into a prototype change and lose the entry)
      Object.defineProperty(merged, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return merged;
}

/**
 * The event an `events.update` writes, built on the event as stored at write
 * time: every top-level field the request changed relative to the copy it
 * read (`read` -> `updated`, client values after validation and the update
 * hooks) is applied, and the tracking properties always; every other field,
 * a server stamp written since the read included, is kept as stored.
 * `clientData` keys are merged onto the stored map, and the CMC server-owned
 * content fields are taken from the stored row.
 */
function mergeOntoStored (stored: WireEvent, read: WireEvent, updated: WireEvent, clientDataUpdate?: Record<string, unknown> | null): WireEvent {
  const merged: WireEvent = structuredClone(stored);
  const keys = new Set([...Object.keys(read), ...Object.keys(updated)]);
  for (const key of keys) {
    // a clientData map update merges below; `clientData: null` clears it like any field
    if (key === 'clientData' && clientDataUpdate != null) continue;
    if (key !== 'modified' && key !== 'modifiedBy' && isDeepStrictEqual(read[key], updated[key])) continue;
    if (updated[key] === undefined) {
      delete merged[key];
    } else {
      merged[key] = structuredClone(updated[key]);
    }
  }
  if (clientDataUpdate != null) merged.clientData = mergeClientDataMap(stored.clientData, clientDataUpdate);
  const content = cmc.preserveServerOwnedContent(stored, merged);
  if (content !== merged.content) merged.content = content;
  return merged;
}

export { sanitizeRequestFiles, mergeOntoStored, stopCmcRetryLoop };
