/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodNext, NodeCallback } from './_types.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';
import type { AccessType, Permission, StreamPermission } from 'business/src/types/public.ts';
import type { DeletionNoticeRow } from 'storages/interfaces/baseStorage/DeletionNoticesLocalDB.ts';
import { createStoredEventChangeNotifier } from './helpers/eventChangeNotifications.ts';
import { cmcReachSettings } from './helpers/cmcReachSettings.ts';
const require = createRequire(import.meta.url);
const { isDeepStrictEqual } = require('node:util');
const slugify = require('utils').slugify;
const timestamp = require('unix-timestamp');
const { fromCallback } = require('utils');

const APIError = require('errors').APIError;
const errors = require('errors').factory;
const ErrorIds = require('errors').ErrorIds;
const ErrorMessages = require('errors').ErrorMessages;

const { ApiEndpoint } = require('utils');

const commonFns = require('./helpers/commonFunctions.ts');
const { streamTreeLimitError } = require('./helpers/streamLimits.ts');
const { quotaRefusal, quotaAdded } = require('./helpers/accountQuotas.ts') as typeof import('./helpers/accountQuotas.ts');
const { readAccountLimits, fieldRefusal, permissionsRefusal, mergedMap } = require('./helpers/accountLimits.ts') as typeof import('./helpers/accountLimits.ts');
const methodsSchema = require('../schema/accessesMethods.ts');
const accessSchema = require('../schema/access.ts').default;
const string = require('./helpers/string.ts');
const { peerFetch } = require('business/src/outbound/peerFetch.ts');
// Account/system-stream permission validation, shared with the consent accept.
const { validateAccountStreamPermissions, accountStreamIdForBareName } = require('business/src/accesses/accountStreamPermissions.ts');
const { FEATURE_PERMISSION_NAMES, findUnknownFeature, unknownFeatureMessage } = require('business/src/accesses/permissionSet.ts');
const { withoutInjectedPermissions } = require('business/src/accesses/injectedPermissions.ts');
const { isManagedStream } = require('business/src/accesses/managedStorePolicy.ts');
const platformAccess = require('business/src/accesses/platformAccess.ts') as typeof import('business/src/accesses/platformAccess.ts');
const { usageFromCalls } = require('business/src/accesses/methodClasses.ts') as typeof import('business/src/accesses/methodClasses.ts');

const cache = require('cache').default;
const { MIN_CHOSEN_TOKEN_LENGTH } = require('business/src/accesses/chosenToken.ts');

const { getMall, storeDataUtils } = require('mall');
const { pubsub } = require('messages');
const { getStorageLayer } = require('storage');

const { integrity } = require('business');
const { parseAccessRef, serializeAccessRef, composeWireAccess, managingAccessBase, managedAccessesOf, isManagedBy } = require('business/src/accesses/refs.ts');
const { withoutCredentialUrls } = require('business/src/accesses/credentialUrls.ts');
const { launchForCaller } = require('business/src/accesses/oauthLaunchWire.ts');
const AccessLogic = require('business/src/accesses/AccessLogic.ts').default;
const { ACCESS_CREATION_FORBIDDEN_MESSAGE } = require('business/src/accesses/AccessLogic.ts');

// Scoped notifications (the structured access-change signal) and the
// deletion of an access with its side effects: helpers/accessDeletion.ts,
// shared with the plugins' teardowns.
const { deleteAccessChain, notifyScopedAccessChange } = require('./helpers/accessDeletion.ts');
// A consent grant whose permissions change re-cuts its live OAuth sessions.
const { reconcileSessionsOfGrant, deleteAccessExchangeSessionsOf } = require('./helpers/oauthSessionReconcile.ts');
const cmc = require('cmc');
const delegation = require('delegation');
const { hiddenRegionOf } = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');
const { getLogger, ready } = require('@pryv/boiler');
const { buildMallForCmc, buildBackgroundMallForCmc, guardCmcBackgroundWrites } = require('./helpers/cmcMall.ts');
const { buildMemberSweep } = require('./helpers/cmcMemberSweep.ts');
const { cmcPeerPolicy }: typeof import('./helpers/cmcCounterpartyVerifier.ts') = require('./helpers/cmcCounterpartyVerifier.ts');
const { setDeletionTeardownStep, trackTeardownDelivery } = require('business/src/auth/deletionTeardown.ts');
const { getDeletionNoticesLocal } = require('business/src/auth/deletionNotices.ts');
const WebhooksRepository = require('business').webhooks.Repository;
const { localFirstFetch } = require('./helpers/localDelivery.ts');
const { rescopeWebhooksOfAccess } = require('./helpers/webhookScopes.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const { addressAliasesOfAccount, addressAliasHolders, maxAliasesPerAccount, ADDRESS_ALIAS_UNAVAILABLE } = require('./helpers/addressAliases.ts') as typeof import('./helpers/addressAliases.ts');

// Breach-scope reverse-index population — see components/platform/src/accessIndex.ts.
// The index maps a bare accessId -> its owning user + minimal metadata so an
// incident responder can scope a breach from an accessId alone. Both hooks
// are non-fatal (never reject): a PlatformDB failure must not break access CRUD.
const { reindexAccessNonFatal } = require('platform/src/accessIndex.ts');
type IndexAccessInput = { id?: unknown; type?: unknown; expires?: unknown; created?: unknown; modified?: unknown };

type AccessLike = {
  id?: string;
  type?: AccessType;
  permissions?: Array<StreamPermission>;
  expires?: number | undefined | null;
  clientData?: {} | undefined | null;
  integrity?: string | null;
  createdBy?: string;
  serial?: number;
  [k: string]: unknown;
};
type MethodContext = BaseMethodContext;

// Per-method param + result shapes mirroring components/api-server/src/schema/accessesMethods.ts.
// Hand-authored (JSON Schema literals there aren't TS-derived yet). Keep these in sync
// with that file when the wire schema changes.
type ItemDeletion = { id: string; deleted?: number };
type AccessesGetParams = { includeDeletions?: boolean; includeExpired?: boolean };
type AccessesGetResult = { accesses?: AccessLike[]; accessDeletions?: AccessLike[] };
type AccessesGetOneParams = { id: string; includeHistory?: boolean };
type AccessesGetOneResult = { access?: AccessLike; current?: string; history?: AccessLike[] };
type AccessesCreateParams = Partial<AccessLike> & { name?: string; permissions?: StreamPermission[]; clientData?: Record<string, unknown>; expireAfter?: number; deviceName?: string | null; randomAlias?: boolean; alias?: string };
type AccessesCreateResult = { access?: AccessLike };
type AccessesUpdateParams = { id: string; update: Partial<AccessLike> & { permissions?: StreamPermission[]; expires?: number | null; expireAfter?: number; clientData?: Record<string, unknown> | null }; targetAccess?: AccessLike; targetBase?: string; narrowingFailed?: string[] };
// __updateNotification: internal scratch slot between snapshotAndApplyUpdate
// (producer) and emitUpdateNotifications (consumer); deleted before response.
type AccessesUpdateResult = { access?: AccessLike; __updateNotification?: { baseId: string; serial: number; compositeId: string } };
type AccessesDeleteParams = {
  id: string;
  accessToDelete?: AccessLike;
  // Full objects behind result.relatedDeletions, captured pre-delete by
  // findRelatedAccesses so the CMC post-delete hook can inspect their
  // clientData after the rows are gone. Internal; never serialized.
  relatedAccessesToDelete?: AccessLike[];
};
type AccessesDeleteResult = { accessDeletion?: ItemDeletion; relatedDeletions?: ItemDeletion[] };
type AccessesCheckAppParams = { requestingAppId: string; deviceName?: string; requestedPermissions: StreamPermission[]; clientData?: Record<string, unknown> | null; expireAfter?: number; token?: string };
type AccessesCheckAppResult = { matchingAccess?: AccessLike; mismatchingAccess?: AccessLike; checkedPermissions?: StreamPermission[]; error?: unknown };

// `forcedStreams` entries an accesses.update request sent back, set aside
// before the schema runs, keyed by the call's params.
const sentForcedStreams = new WeakMap<object, unknown[]>();

function isForcedStreamsEntry (perm: unknown): boolean {
  return perm != null && typeof perm === 'object' && (perm as { feature?: unknown }).feature === 'forcedStreams';
}

function storedForcedStreams (access: AccessLike | null | undefined): unknown[] {
  return ((access?.permissions ?? []) as unknown[]).filter(isForcedStreamsEntry);
}

export default async function produceAccessesApiMethods (api: { register (...args: unknown[]): unknown }) {
  const dbFindOptions = { projection: { calls: 0, deleted: 0 } };
  const config = await ready();
  // Owner-facing usage: a personal caller reads each access's call counters
  // as `usage` (accesses.get, its deletion records, the accesses.getOne head).
  // Absent when access tracking is off: there is nothing to report then.
  // Decided once per request (the setting is read per request, like the other
  // runtime switches of this file).
  const withCallsFindOptions = { projection: { deleted: 0 } };
  function reportsUsage (context: MethodContext): boolean {
    return !!config.get('accessTracking:isActive') && context.access?.isPersonal() === true;
  }
  function findOptionsFor (withUsage: boolean) {
    return withUsage ? withCallsFindOptions : dbFindOptions;
  }
  function deletionFindOptionsFor (withUsage: boolean) {
    return withUsage ? {} : { projection: { calls: 0 } };
  }
  // Replaces the raw (storage-keyed) counters on a wire access by `usage`, for
  // a personal caller; any other caller never receives them.
  function attachUsage (withUsage: boolean, wire: Record<string, unknown>): Record<string, unknown> {
    const calls = wire.calls;
    delete wire.calls;
    if (withUsage) {
      wire.usage = usageFromCalls(calls as Record<string, unknown> | null | undefined);
    }
    return wire;
  }
  const mall = await getMall();
  const storageLayer = await getStorageLayer();
  // The events the CMC post-hooks write or stamp after the call answered
  // notify like an API write of the row as stored.
  const notifyStoredEventChange = createStoredEventChangeNotifier(
    (userId: string, eventId: string) => mall.events.getOne(userId, eventId), getLogger('cmc:notify'));
  // Per call: the account's listeners are told of each event a post-hook changed.
  // (The returned promise never rejects.)
  const cmcEventNotifierFor = (user: { id?: string | null; username?: string | null } | null | undefined) =>
    (_userId: string, event: { id?: string } | null | undefined): void => {
      if (user?.id != null && user.username != null) notifyStoredEventChange({ id: user.id, username: user.username }, event?.id);
    };
  // Composed CMC mall (with `.accesses`) for the accesses.delete post-hook.
  const mallForCmc = await buildMallForCmc();
  // Group accounts: a deleted or narrowed membership is offboarded, a deleted
  // patient relationship has its member children swept through the grant.
  const cmcMemberSweep = await buildMemberSweep(api);
  const webhooksRepository = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);

  // RETRIEVAL

  api.register(
    'accesses.get',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.get.params),
    findAccessibleAccesses,
    includeDeletionsIfRequested
  );

  async function findAccessibleAccesses (context: MethodContext, params: AccessesGetParams, result: AccessesGetResult, next: MethodNext) {
    const currentAccess = context.access;
    const accessesRepository = storageLayer.accesses;
    if (currentAccess == null) { return next(new Error('AF: Access cannot be null at this point.')); }
    const withUsage = reportsUsage(context);
    try {
      let accesses: AccessLike[] = await fromCallback((cb: NodeCallback) => accessesRepository.find(context.user, {}, findOptionsFor(withUsage), cb));
      accesses = withoutHiddenPlatformAccesses(currentAccess, accesses);
      if (!currentAccess.canListAnyAccess()) {
        // app -> only the accesses it created, including those created under
        // a caller id (`createdBy` is then `<id> <callerId>`)
        accesses = accesses.filter((a: AccessLike) => isManagedBy(a, currentAccess.id));
      }
      if (excludeExpired(params)) {
        accesses = accesses.filter((a: AccessLike) => !isAccessExpired(a));
      }
      // Compose wire-format ids + strip internal serial fields, then
      // attach apiEndpoint.
      result.accesses = accesses.map((a: AccessLike) => {
        const wire = attachUsage(withUsage, composeWireAccess(a));
        wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
        return launchForCaller(currentAccess.isPersonal(), mayShowCredentials(context, a) ? wire : withoutCredentials(wire));
      });
      next();
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    function excludeExpired (params: { includeExpired?: boolean }) {
      return !params.includeExpired;
    }
  }

  async function includeDeletionsIfRequested (context: MethodContext, params: AccessesGetParams, result: AccessesGetResult, next: MethodNext) {
    if (!params.includeDeletions) {
      return next();
    }
    const currentAccess = context.access;
    const accessesRepository = storageLayer.accesses;
    const withUsage = reportsUsage(context);
    try {
      let deletions: AccessLike[] = await fromCallback((cb: NodeCallback) => accessesRepository.findDeletionRecords(context.user, {}, deletionFindOptionsFor(withUsage), cb));
      deletions = withoutHiddenPlatformAccesses(currentAccess, deletions || []);
      if (!currentAccess.canListAnyAccess()) {
        // app -> only the accesses it created (caller-id forms included)
        deletions = (deletions || []).filter((d: AccessLike) => isManagedBy(d, currentAccess.id));
      }
      // A deleted access's token no longer opens anything: never returned.
      result.accessDeletions = (deletions || []).map((d: AccessLike) => launchForCaller(currentAccess.isPersonal(), withoutCredentials(attachUsage(withUsage, composeWireAccess(d)))));
      next();
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
  }

  // GET ONE

  api.register(
    'accesses.getOne',
    commonFns.basicAccessAuthorizationCheck,
    commonFns.getParamsValidation(methodsSchema.getOne.params),
    findOneAccess
  );

  async function findOneAccess (context: MethodContext, params: AccessesGetOneParams, result: AccessesGetOneResult, next: MethodNext) {
    let ref;
    try {
      ref = parseAccessRef(params.id);
    } catch (e) {
      return next(errors.unknownResource('access', params.id));
    }
    const accessesRepository = storageLayer.accesses;
    const withUsage = reportsUsage(context);
    let head: { id: string; serial?: number; createdBy?: string; [k: string]: unknown } | null = null;
    try {
      head = await fromCallback((cb: NodeCallback) =>
        accessesRepository.findOne(context.user, { id: ref.base }, findOptionsFor(withUsage), cb));
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (head == null || isHiddenPlatformAccess(context.access, head)) return next(errors.unknownResource('access', params.id));
    // Visibility: a caller that cannot list every access sees itself and the accesses it manages only.
    if (!context.access.canListAnyAccess()) {
      const createdByBase = typeof head.createdBy === 'string'
        ? managingAccessBase(head.createdBy)
        : null;
      const isOwn = head.id === context.access.id;
      const isManaged = createdByBase === context.access.id;
      if (!isOwn && !isManaged) {
        return next(errors.unknownResource('access', params.id));
      }
    }
    const showCredentials = mayShowCredentials(context, head);
    // A non-personal caller reading its own access gets its own token, not the
    // credentials another account stamped in its clientData (a consent peer's
    // back-channel endpoint): the same removal access-info applies.
    const ownClientDataRedacted = context.access.type !== 'personal' && head.id === context.access.id;
    const forCaller = <T extends { clientData?: unknown }>(wire: T): T => {
      if (ownClientDataRedacted && wire.clientData != null) wire.clientData = withoutCredentialUrls(wire.clientData);
      // The launch context is the hooks' to tell: shown to a personal caller only.
      return launchForCaller(context.access.isPersonal(), wire);
    };
    const currentSerial = head.serial == null ? null : head.serial;
    const wantsSpecific = ref.serial != null;
    const specificMatchesHead = wantsSpecific && currentSerial != null && ref.serial === currentSerial;
    if (!wantsSpecific || specificMatchesHead) {
      // Current head — return as-is (counters are reported on the head only,
      // never on a snapshot).
      const wire = attachUsage(withUsage, composeWireAccess(head));
      wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
      result.access = forCaller(showCredentials ? wire : withoutCredentials(wire));
    } else if (currentSerial != null && ref.serial < currentSerial) {
      // Obsolete composite — historical row, with a `current` hint pointing
      // at the live head's composite id.
      let history: AccessLike[] = [];
      try {
        history = await accessesRepository.findHistory(context.user, ref.base);
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
      const snapshot = (history || []).find((h: AccessLike & { serial?: number }) => (h.serial ?? null) === ref.serial);
      if (snapshot == null) return next(errors.unknownResource('access', params.id));
      const wire = composeWireAccess(snapshot, ref.base);
      delete wire.calls; // a snapshot's counters are internal, never reported
      wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
      result.access = forCaller(showCredentials ? wire : withoutCredentials(wire));
      result.current = serializeAccessRef({ base: ref.base, serial: currentSerial });
    } else {
      // Requested a serial > head's current (never existed) or the head
      // was never updated and a serial was provided.
      return next(errors.unknownResource('access', params.id));
    }
    if (params.includeHistory) {
      try {
        const history = await accessesRepository.findHistory(context.user, ref.base);
        result.history = (history || []).map((h: AccessLike) => {
          const wire = composeWireAccess(h, ref.base);
          delete wire.calls; // a snapshot's counters are internal, never reported
          wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
          return forCaller(showCredentials ? wire : withoutCredentials(wire));
        });
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
    }
    next();
  }

  // PLATFORM ACCESSES

  /**
   * Whether `access` is a platform access the caller may not see: every
   * platform access, for a caller that is not one (the account holder
   * included). Answered as if it did not exist.
   */
  function isHiddenPlatformAccess (caller: { isPlatformAccess?: () => boolean } | null | undefined, access: unknown): boolean {
    return caller?.isPlatformAccess?.() !== true && platformAccess.isPlatformAccess(access as never);
  }

  function withoutHiddenPlatformAccesses<T> (caller: { isPlatformAccess?: () => boolean } | null | undefined, accesses: T[]): T[] {
    if (caller?.isPlatformAccess?.() === true) return accesses;
    return accesses.filter((a) => !platformAccess.isPlatformAccess(a as never));
  }

  const MANAGED_STORE_HINT = 'stream ids starting with ":_managed:"';
  const MARKER_REFUSAL = 'clientData.managedStorage is written by the server only (platform accesses) and cannot be set through the API.';
  const RESERVED_NAME_REFUSAL = 'Access names starting with "' + platformAccess.PLATFORM_NAME_PREFIX + '" are reserved to the platform.';

  /**
   * The managed store's platform accesses on accesses.create (after the ids
   * are canonical, before any permission check):
   *   - the marker `clientData.managedStorage` is refused from any body;
   *   - a `platform:` name is refused to every creator but a platform access;
   *   - an access created by a platform access is one too: the server stamps
   *     its lineage (`{ role: 'child', rootId }`) and prefixes its name, and
   *     refuses stream permissions outside the managed store and `randomAlias`
   *     (an alias is a routing name of the account).
   */
  function platformAccessCreateHook (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (platformAccess.namesMarker(params.clientData)) return next(errors.forbidden(MARKER_REFUSAL));
    const creator = context.access;
    if (creator?.isPlatformAccess?.() !== true) {
      if (platformAccess.isReservedName(params.name)) return next(errors.forbidden(RESERVED_NAME_REFUSAL));
      return next();
    }
    const outside = platformAccess.streamsOutsideManagedStore(params.permissions);
    if (outside.length > 0) {
      return next(errors.invalidOperation('A platform access holds stream permissions of the managed store only (' + MANAGED_STORE_HINT + ').', { streamIds: outside }));
    }
    if (params.randomAlias === true) {
      return next(errors.invalidOperation('A platform access carries no alias: create it without "randomAlias".'));
    }
    const rootId = platformAccess.rootIdOf(creator);
    if (rootId == null) return next(errors.unexpectedError(new Error('platform access without a root id')));
    params.name = platformAccess.platformName(params.name);
    params.clientData = { ...(params.clientData ?? {}), [platformAccess.MARKER_KEY]: platformAccess.childMarker(rootId) };
    next();
  }

  /** accesses.update, before the target is loaded: the marker is refused from any body. */
  function platformAccessUpdateForgeHook (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (platformAccess.namesMarker(params.update?.clientData)) return next(errors.forbidden(MARKER_REFUSAL));
    next();
  }

  /**
   * accesses.update, once the target is loaded (and judged visible): a
   * platform target keeps its marker (storage merges `clientData` one level
   * deep and a null `clientData` would drop it), keeps a `platform:` name and
   * stream permissions of the managed store only; any other target may not
   * take a `platform:` name.
   */
  function platformAccessUpdateHook (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const target = params.targetAccess;
    const update = params.update;
    if (!platformAccess.isPlatformAccess(target as never)) {
      if (update?.name !== undefined && platformAccess.isReservedName(update.name)) return next(errors.forbidden(RESERVED_NAME_REFUSAL));
      return next();
    }
    if (Array.isArray(update?.permissions)) {
      const outside = platformAccess.streamsOutsideManagedStore(update.permissions);
      if (outside.length > 0) {
        return next(errors.invalidOperation('A platform access holds stream permissions of the managed store only (' + MANAGED_STORE_HINT + ').', { streamIds: outside }));
      }
    }
    if (update?.name !== undefined) update.name = platformAccess.platformName(update.name);
    if (update != null && update.clientData !== undefined) {
      const stored = (target!.clientData ?? {}) as Record<string, unknown>;
      let appData = update.clientData as Record<string, unknown> | null;
      if (appData === null) {
        // "clear clientData": every other key removed (a null entry removes it in the merge)
        appData = {};
        for (const key of Object.keys(stored)) if (key !== platformAccess.MARKER_KEY) appData[key] = null;
      }
      update.clientData = { ...appData, [platformAccess.MARKER_KEY]: stored[platformAccess.MARKER_KEY] };
    }
    next();
  }

  // CREATION

  // The reach stamp is honoured only with this core's own `cmc:reach:enabled`,
  // within its own `cmc:reach:maxTtl` (read at each create).
  // The grant's expired reach children are deleted and its live ones counted
  // against `cmc:reach:maxLivePerGrant` before the insert; after it, the
  // grant is read again (reach off since) and the cap counted again.
  const cmcReachCreateDeps = {
    errors,
    reach: () => cmcReachSettings(config),
    mall: mallForCmc,
    logger: getLogger('cmc:reach-children'),
  };
  const cmcAccessCreateForgePreventionHook = cmc.createAccessCreateForgePreventionHook(cmcReachCreateDeps);
  const cmcReachChildCreatedHook = cmc.createReachChildCreatedHook(cmcReachCreateDeps);
  // A counterparty whose platform is not exchanged with creates no access and
  // changes none of those it made.
  const cmcPeerHostAccessGateHook = cmc.createPeerHostAccessGateHook({ errors, peerPolicy: cmcPeerPolicy(), mall: mallForCmc, logger: getLogger('cmc:peer-policy') });
  const cmcAccessUpdateForgePreventionHook = cmc.createAccessUpdateForgePreventionHook({ errors });
  // The names the plugin gives a relationship's accesses are computable: never
  // given through the API (an update keeping a stored one passes, once the
  // target is loaded).
  const cmcAccessCreateReservedNameGuard = cmc.createAccessReservedNameGuardHook({ errors }, 'create');
  const cmcAccessUpdateReservedNameGuard = cmc.createAccessReservedNameGuardHook({ errors }, 'update');
  // After the target is loaded: an access carrying `clientData.cmc` keeps it.
  const cmcAccessUpdateStampGuardHook = cmc.createAccessUpdateStampGuardHook({ errors });
  const cmcAccessProvisionAppScopeHook = cmc.createAccessProvisionAppScopeHook({
    mall,
    logger: getLogger('cmc:access-provision-app-scope'),
  });

  // Account-delegation guard hooks. Gated on `delegation:active` (default
  // true). When inactive each slot is a passthrough so the register chains
  // below stay structurally identical. Except the two forge hooks: a client
  // never writes `clientData.delegation`, delegation on or off, or a marker
  // written while it is off would be trusted once it is turned on.
  const delegationActive = config.get('delegation:active') !== false;
  // How many aliases (minted access aliases and former usernames) one account
  // may hold before `randomAlias` is refused. Read per request so a config
  // change applies without a restart.
  const getMaxAliasesPerAccount = (): number => maxAliasesPerAccount(config);
  const delegationPassthrough = (context: MethodContext, params: unknown, result: unknown, next: MethodNext) => next();
  const delegationAccessCreateForgePreventionHook = delegation.createAccessCreateForgePreventionHook({ errors });
  const delegationAccessUpdateForgePreventionHook = delegation.createAccessUpdateForgePreventionHook({ errors });
  const delegationAccessesUpdateGuardHook = delegationActive
    ? delegation.createAccessesUpdateGuardHook({ errors })
    : delegationPassthrough;
  const delegationAccessesDeleteGuardHook = delegationActive
    ? delegation.createAccessesDeleteGuardHook({ errors })
    : delegationPassthrough;
  const delegationAccessCreateLineageHook = delegationActive
    ? delegation.createAccessCreateLineageHook()
    : delegationPassthrough;
  const delegationAccessesUpdateMarkerPreserveHook = delegationActive
    ? delegation.createAccessesUpdateMarkerPreserveHook()
    : delegationPassthrough;

  api.register(
    'accesses.create',
    commonFns.basicAccessAuthorizationCheck,
    applyDefaultsForCreation,
    refuseUnknownFeaturePermissions,
    commonFns.getParamsValidation(methodsSchema.create.params),
    checkAccessSizesForCreate,
    canonicalizePermissionStreamIds,
    cmcPeerHostAccessGateHook,
    cmcAccessCreateForgePreventionHook,
    cmcAccessCreateReservedNameGuard,
    refuseHiddenStreamPermissions,
    delegationAccessCreateForgePreventionHook,
    delegationAccessCreateLineageHook,
    platformAccessCreateHook,
    dpopBindingCreateGuard,
    applyPrerequisitesForCreation,
    checkAccessQuota,
    applyAccountStreamsValidation,
    refuseAccountFieldNameCollision,
    createDataStructureFromPermissions,
    cleanupPermissions,
    createAccess,
    cmcReachChildCreatedHook,
    cmcAccessProvisionAppScopeHook,
    addIntegrityToContext,
    createAnswerLaunchForCaller
  );

  /**
   * Last step of a create: an access a session creates inherits the
   * session's launch (`clientData.oauth.launch`); its creator, and the holder
   * it hands the token to, read the answer without it. After the integrity
   * step, which checks the access as stored.
   */
  function createAnswerLaunchForCaller (context: MethodContext, _params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (result.access != null) result.access = launchForCaller(context.access.isPersonal(), result.access);
    next();
  }

  // Size limits (limits.fields, limits.accesses), on what the call sends:
  // before the server stamps `clientData` and before the creator's
  // restrictions are appended to `permissions`.
  function checkAccessSizesForCreate (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    next(fieldRefusal(limits, 'clientData', params.clientData) ?? permissionsRefusal(limits, params.permissions));
  }

  // Account quota (limits.account.maxAccesses), once the caller is known to be
  // allowed to create this access and before any stream or alias is made for
  // it. An access a platform access creates is the platform's: neither counted
  // nor refused.
  async function checkAccessQuota (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    if (limits.maxAccesses <= 0 || platformAccess.isPlatformAccess(params as never)) return next();
    next(await quotaRefusal(context.user.id!, limits, { accesses: 1 }));
  }

  // The same for an update, once the access is loaded: only what the update
  // carries is checked, against what is stored.
  function checkAccessSizesForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const limits = readAccountLimits((key: string) => config.get(key));
    const stored = params.targetAccess!;
    const update = params.update;
    const refusal = update.clientData === undefined
      ? null
      : fieldRefusal(limits, 'clientData', mergedMap(stored.clientData, update.clientData), stored.clientData);
    next(refusal ?? permissionsRefusal(limits, update.permissions, stored.permissions));
  }

  // `checkedPermissions` is sent back to accesses.create or update.
  function checkAccessSizesForCheckApp (context: MethodContext, params: AccessesCheckAppParams, result: AccessesCheckAppResult, next: MethodNext) {
    next(permissionsRefusal(readAccountLimits((key: string) => config.get(key)), params.requestedPermissions));
  }

  function applyDefaultsForCreation (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    params.type ??= 'shared';
    next();
  }

  /**
   * Feature permission names are a closed set. At creation the schema refuses
   * any other name too, but its `oneOf` failure does not say which entry is
   * wrong: this step runs first and names it. Entries of another shape are left to the
   * schema. `held`: names the access being updated already holds (kept).
   */
  function unknownFeaturePermissionError (permissions: unknown, held?: ReadonlySet<string>) {
    const unknown = findUnknownFeature(permissions, held);
    if (unknown == null) return null;
    return errors.invalidParametersFormat(unknownFeatureMessage(unknown.feature),
      { feature: unknown.feature, knownFeatures: [...FEATURE_PERMISSION_NAMES] });
  }

  function refuseUnknownFeaturePermissions (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    next(unknownFeaturePermissionError(params?.permissions));
  }

  /**
   * A permission whose id is the bare name of an account field (`email` for
   * `:system:email`), with a `defaultName` and no such stream, would create
   * an ordinary empty stream that looks like the account field on the
   * consent screen. Refused before any stream is created (the creation loop
   * runs entry by entry). A trashed stream counts as existing (it is
   * untrashed). Returns the error for the first such entry, or null.
   */
  async function accountFieldNameCollisionError (context: MethodContext, permissions: unknown) {
    if (!Array.isArray(permissions)) return null;
    for (const permission of permissions as StreamPermission[]) {
      // A `none` entry never creates its stream (ensurePermissionStream).
      if (typeof permission?.streamId !== 'string' || permission.defaultName == null || permission.level === 'none') continue;
      const accountStreamId = accountStreamIdForBareName(permission.streamId);
      if (accountStreamId == null) continue;
      if (await context.streamForStreamId(permission.streamId, null) != null) continue;
      return accountFieldNameCollision(permission.streamId, accountStreamId);
    }
    return null;
  }

  function accountFieldNameCollision (streamId: string, accountStreamId: string) {
    return errors.invalidOperation(ErrorMessages[ErrorIds.AccountFieldNameCollision],
      { param: streamId, accountStreamId });
  }

  async function collisionCheckOutcome (context: MethodContext, permissions: unknown) {
    try {
      return await accountFieldNameCollisionError(context, permissions);
    } catch (err) {
      return errors.unexpectedError(err);
    }
  }

  // Personal callers only: they are the ones whose `defaultName` creates the stream.
  async function refuseAccountFieldNameCollision (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (!context.access.isPersonal()) return next();
    next(await collisionCheckOutcome(context, params.permissions));
  }

  async function refuseAccountFieldNameCollisionForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (!context.access.isPersonal() || !Array.isArray(params.update?.permissions)) return next();
    next(await collisionCheckOutcome(context, params.update.permissions));
  }

  // On update the closed set applies to the names the access does not
  // already hold: an access stored with an unknown name (before the set was
  // closed) can still be updated with its permissions as read back.
  function refuseUnknownFeaturePermissionsForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (!Array.isArray(params.update?.permissions)) return next();
    const held = new Set<string>();
    for (const p of (params.targetAccess?.permissions ?? []) as Array<{ feature?: unknown }>) {
      if (typeof p?.feature === 'string') held.add(p.feature);
    }
    next(unknownFeaturePermissionError(params.update.permissions, held));
  }

  /**
   * The `forcedStreams` feature permission is server-owned: no request writes
   * one (accesses migrated from v1 hold it, and a child access gets its
   * creator's), yet an access read back shows it. A client that sends back
   * the permissions it read (read, modify, write) sends it too, in a shape
   * the schema has no room for. Such entries are set aside here, before the
   * schema judges the request, and checked once the access is loaded
   * (refuseChangedForcedStreamsForUpdate). The stored ones are kept by
   * enforceUpdateChainRules whatever the request sends.
   */
  function setAsideForcedStreamsForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const permissions = params?.update?.permissions as unknown;
    if (!Array.isArray(permissions) || !permissions.some(isForcedStreamsEntry)) return next();
    sentForcedStreams.set(params, permissions.filter(isForcedStreamsEntry));
    params.update.permissions = permissions.filter((p: unknown) => !isForcedStreamsEntry(p));
    next();
  }

  // A `forcedStreams` entry sent back must be one the access holds, unchanged.
  function refuseChangedForcedStreamsForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const sent = sentForcedStreams.get(params);
    if (sent == null) return next();
    sentForcedStreams.delete(params);
    const stored = storedForcedStreams(params.targetAccess);
    for (const entry of sent) {
      if (!stored.some((s) => isDeepStrictEqual(s, entry))) {
        return next(errors.forbidden('The forcedStreams permission is set by the server: send it back as read, or leave it out; it cannot be created or changed through accesses.update.'));
      }
    }
    next();
  }

  /**
   * Rewrites every permission `streamId` to its canonical spelling before any
   * check reads it. The permission walk and the plugin guards below compare
   * ids, and the stored value is the canonical one: a check that judged
   * `:local::system:email` as a local stream (reached by a `*` grant on the
   * local store) while the account field `:system:email` got stored would let
   * a creator hand out a permission it does not hold. One rewrite, ahead of
   * every check that compares ids, so every check and the write see the same id.
   */
  function canonicalizeStreamPermissions (permissions: unknown) {
    if (!Array.isArray(permissions)) return;
    for (const permission of permissions as StreamPermission[]) {
      if (typeof permission?.streamId === 'string') {
        permission.streamId = storeDataUtils.canonicalStreamId(permission.streamId);
      }
    }
  }

  /**
   * An access holds one level per stream: the permission map is keyed by
   * stream id, so a second entry for the same stream (in any spelling) would
   * silently replace the first, the kept level depending on the order. Refused
   * instead, once the ids are canonical.
   */
  function duplicateStreamPermissionError (permissions: unknown) {
    if (!Array.isArray(permissions)) return null;
    const seen = new Set<string>();
    for (const permission of permissions as StreamPermission[]) {
      if (typeof permission?.streamId !== 'string') continue;
      if (seen.has(permission.streamId)) {
        return errors.invalidRequestStructure(`Stream "${permission.streamId}" appears in more than one permission; give each stream a single level.`, { streamId: permission.streamId });
      }
      seen.add(permission.streamId);
    }
    return null;
  }

  function canonicalizePermissionStreamIds (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    canonicalizeStreamPermissions(params.permissions);
    next(duplicateStreamPermissionError(params.permissions));
  }

  function canonicalizePermissionStreamIdsForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    canonicalizeStreamPermissions(params.update?.permissions);
    next(duplicateStreamPermissionError(params.update?.permissions));
  }

  /**
   * accesses.create / accesses.update: a permission inside a hidden region
   * (business/src/streams/hiddenRegions.ts: the CMC and account-delegation
   * internal subtrees) is never granted, whatever the caller, the personal
   * access included: 403 `forbidden` with the region's own `data.id`
   * (`cmc-protected-stream-grant`, `delegation-protected-stream-grant`). A
   * grant would show nothing (the read paths ignore it), and a capability's
   * offer is valid only because nothing but the requester's core writes or
   * exposes its stream. The plugins mint their own accesses through the mall.
   * accesses.checkApp (`requestedPermissions`) answers the same, whether the
   * stream exists or not: it would otherwise name the stream.
   */
  function refuseHiddenStreamPermissions (context: MethodContext, params: AccessesCreateParams | AccessesUpdateParams | AccessesCheckAppParams, result: unknown, next: MethodNext) {
    const p = params as { permissions?: unknown; requestedPermissions?: unknown; update?: { permissions?: unknown } | null } | null | undefined;
    // Every list a caller can send is judged: a batch or socket.io call passes
    // its params as sent, so an update may carry a top-level `permissions` too.
    const permissions = [p?.permissions, p?.update?.permissions, p?.requestedPermissions]
      .filter(Array.isArray)
      .flat();
    for (const permission of permissions as Array<{ streamId?: unknown } | null>) {
      const region = hiddenRegionOf(permission?.streamId);
      if (region == null) continue;
      return next(errors.forbidden('Permissions on ' + region.root + ' and its streams cannot be granted.',
        { id: region.grantErrorId, streamId: storeDataUtils.canonicalStreamId(permission!.streamId as string) }));
    }
    next();
  }

  /**
   * The DPoP key binding (`clientData.dpop`) is written ONLY by the OAuth
   * token-issuance path (storage-direct, not this method). Rejecting it
   * here keeps the resource-server's sender-constraint check authoritative
   * — a caller cannot mint a self-bound access out of band — and mirrors
   * the update-path anti-downgrade guard.
   */
  function dpopBindingCreateGuard (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    const cd = params.clientData as Record<string, unknown> | null | undefined;
    if (cd != null && cd.dpop !== undefined) {
      return next(errors.forbidden('clientData.dpop is reserved for the OAuth token-issuance path and cannot be set through accesses.create.'));
    }
    // `clientData.oauth` (a session's link to its consent grant, a grant's
    // client, a session's launch context) is written by the OAuth flow only,
    // storage-direct.
    if (cd != null && cd.oauth !== undefined) {
      return next(errors.forbidden('clientData.oauth is reserved for the OAuth authorization flow and cannot be set through accesses.create.'));
    }
    next();
  }

  async function applyPrerequisitesForCreation (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (params.type === 'personal') {
      return next(errors.forbidden('Personal accesses are created automatically on login.'));
    }
    const permissions = params.permissions!;
    for (const permission of permissions) {
      if (permission.streamId != null) {
        try {
          commonFns.isValidStreamIdForQuery(permission.streamId, permission, 'permissions');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return next(errors.invalidRequestStructure(msg, params.permissions));
        }
      }
    }
    const access = context.access;
    // Checked again inside canCreateAccess; here for its own message.
    if (!access.isPersonal() && !access.canCreateAccesses()) {
      return next(errors.forbidden(ACCESS_CREATION_FORBIDDEN_MESSAGE));
    }
    if (!(await access.canCreateAccess(params))) {
      return next(errors.forbidden('Your access token has insufficient permissions ' +
                'to create this new access.'));
    }
    // (Restrictions such as `secretSharing: forbidden`, and the creator's
    // narrower entries below a granted stream, are appended to
    // params.permissions inside canCreateAccess, so they apply to
    // accesses.update as well as create.)
    if (params.token != null) {
      params.token = slugify(params.token);
      if (string.isReservedToken(params.token)) {
        return next(errors.invalidItemId('The specified token is not allowed.'));
      }
      // A chosen token is a bearer credential: a short one can be guessed.
      // Measured after slugify, on what is stored. Existing tokens are not checked.
      const chosenLength = (params.token as string).length;
      if (chosenLength < MIN_CHOSEN_TOKEN_LENGTH) {
        return next(errors.invalidParametersFormat(
          `The specified token must be at least ${MIN_CHOSEN_TOKEN_LENGTH} characters long (after slugification); omit it to get a generated one.`,
          { tokenLength: chosenLength }));
      }
    } else {
      const accessesRepository = storageLayer.accesses;
      params.token = accessesRepository.generateToken();
    }
    // An alias is a platform-wide routing name: only the server mints one.
    if (params.alias != null) {
      return next(errors.forbidden('The alias of an access is set by the server; request one with "randomAlias".'));
    }
    // `randomAlias` is kept until createAccess: the alias is minted there,
    // after every refusal, so a refused create reserves nothing.
    const expireAfter = params.expireAfter;
    delete params.expireAfter;
    if (expireAfter != null) {
      if (expireAfter >= 0) { params.expires = timestamp.now() + expireAfter; } else { return next(errors.invalidParametersFormat('expireAfter cannot be negative.')); }
    }
    // A managed shared access cannot outlive its managing app's expiry.
    // Enforced on create for consistency with the update path (BREAKING —
    // see CHANGELOG-v2.md). Parent with `expires: null` imposes no
    // constraint. A shared created by an expiring app without `expireAfter`
    // takes the app's expiry: no expiry would outlive it.
    if (access.type === 'app' && params.type === 'shared' && access.expires != null && params.expires == null) {
      params.expires = access.expires;
    }
    if (access.expires != null && params.expires != null && params.expires > access.expires) {
      return next(errors.invalidOperation(
        'New access cannot expire later than the managing access.',
        { parentExpires: access.expires, requestedExpires: params.expires }
      ));
    }
    context.initTrackingProperties(params);
    return next();
  }

  /**
   * If user is creating an access for system streams, apply some validations.
   */
  function applyAccountStreamsValidation (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (params.permissions == null) { return next(); }
    const err = validateAccountStreamPermissions(params.permissions);
    if (err != null) { return next(err); }
    return next();
  }

  /**
   * The same account/system-stream validation as accesses.create, applied to
   * accesses.update. `update.permissions` replaces the stored array wholesale,
   * so when the key is present the whole submitted set is validated (exact
   * create-parity); when it is absent the stored permissions are untouched and
   * left as-is. Registered before enforceUpdateChainRules so a statically
   * invalid set never reaches the DB-heavy chain rules or the write.
   */
  function applyAccountStreamsValidationForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (!Array.isArray(params.update?.permissions)) { return next(); }
    const err = validateAccountStreamPermissions(params.update.permissions);
    if (err != null) { return next(err); }
    return next();
  }

  // Creates default data structure from permissions if needed, for app
  // authorization.
  //
  async function createDataStructureFromPermissions (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    const access = context.access;
    if (!access.isPersonal()) { return next(); } // a personal caller only
    for (const permission of params.permissions!) {
      try {
        await ensurePermissionStream(context, permission);
      } catch (e) {
        return next(e);
      }
    }
    return next();
  }

  // Creates (or untrashes) the stream a permission names when the permission
  // carries a `defaultName`; shared by accesses.create and accesses.update.
  // A permission without `defaultName` may name a stream that does not exist
  // yet: it applies once that stream is created. A `none` permission withholds
  // a stream and never creates nor untrashes it, whatever `defaultName` says.
  async function ensurePermissionStream (context: MethodContext, permission: StreamPermission) {
    // We ensure stream Exists only if streamid is !== '*' and if a defaultName is provided
    if (permission.streamId == null ||
              permission.streamId === '*' ||
              permission.level === 'none' ||
              permission.defaultName == null) { return; }
    // CMC plugin owns the `:_cmc:*` namespace: reserved parents are
    // provisioned at user-creation time, user-creatable scopes under
    // `:_cmc:apps:<app>` and plugin-managed sub-streams are created on
    // demand by the plugin. Letting this code attempt creation here
    // would hit the local-store streamId regex which rejects the
    // colon and fail valid permissions like `:_cmc:inbox` or
    // `:_cmc:apps:<app>` at access-create time.
    if (permission.streamId.startsWith(':_cmc:')) { return; }
    // The managed store's streams are the platform's: an access request
    // naming one never creates nor untrashes it.
    if (isManagedStream(permission.streamId)) { return; }
    const existingStream = await context.streamForStreamId(permission.streamId, null);
    if (existingStream != null) {
      if (!existingStream.trashed) { return; }
      // untrash stream; the store answers its own (unprefixed) id, so address
      // the update to that store, not to the local stream with the same id
      const [existingStoreId] = storeDataUtils.parseStoreIdAndStoreItemId(permission.streamId);
      const fullId = storeDataUtils.getFullItemId(existingStoreId, existingStream.id);
      const update: { id: string; trashed: boolean; modified?: number; modifiedBy?: string } = { id: fullId, trashed: false };
      context.updateTrackingProperties(update);
      try {
        await mall.streams.update(context.user.id, update);
      } catch (err) {
        throw errors.unexpectedError(err);
      }
      return;
    }
    // create new stream (same id screen as streams.create)
    const [, itemId] = storeDataUtils.parseStoreIdAndStoreItemId(permission.streamId);
    if (string.isReservedId(itemId) || string.isBuiltInPropertyName(itemId)) {
      throw errors.invalidItemId('The specified id "' + permission.streamId + '" is not allowed.');
    }
    const newStream: { id: string; name: string; parentId: string | null; clientData?: { 'pryv-cmc-virtual'?: { revealedBy: string } } } = {
      id: permission.streamId,
      name: permission.defaultName,
      parentId: null
    };

    // check validity of Id if stream is local store
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(permission.streamId);
    if (storeId === 'local') {
      if (!commonFns.isValidStreamIdForCreation(permission.streamId)) {
        throw errors.invalidRequestStructure(`Error while creating stream for access. Invalid 'permission' parameter, forbidden character(s) in streamId '${permission.streamId}'. StreamId should be of length 1 to 100 chars, with lowercase letters, numbers or dashes.`, permission);
      }
    } else {
      newStream.parentId = ':' + storeId + ':';
    }
    const limitError = await streamTreeLimitError(mall, (key: string) => config.get(key), context.user.id, storeId, null, 1, 1);
    if (limitError != null) throw limitError;

    context.initTrackingProperties(newStream);
    try {
      await mall.streams.create(context.user.id, newStream);
    } catch (err) {
      if (err instanceof APIError) {
        throw err;
      }
      throw errors.unexpectedError(err);
    }
  }

  /**
   * Strips off the properties in permissions that are used to create the default data structure
   * (for app authorization).
   */
  function cleanupPermissions (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (!params.permissions) {
      return next();
    }
    params.permissions.forEach(function (perm: StreamPermission) {
      delete perm.defaultName;
      delete perm.name;
    });
    next();
  }

  /** The alias an access created by `creator` inherits: the creator's own, unless it is personal. */
  function inheritedAlias (creator: { isPersonal?: () => boolean; alias?: unknown } | null | undefined): string | null {
    if (creator == null || creator.isPersonal?.() === true) return null;
    return typeof creator.alias === 'string' && creator.alias.length > 0 ? creator.alias : null;
  }

  /** The consent grant an OAuth session access was minted under (base id), or null for any other access. */
  function oauthGrantOfSession (creator: { type?: unknown; clientData?: unknown } | null | undefined): string | null {
    if (creator?.type !== 'app') return null;
    const oauth = (creator.clientData as { oauth?: { dataGrantId?: unknown } } | null | undefined)?.oauth;
    return typeof oauth?.dataGrantId === 'string' && oauth.dataGrantId.length > 0 ? oauth.dataGrantId : null;
  }

  /** The lineage an OAuth session access records (with its grant), or null. */
  function oauthLineageOfSession (creator: { type?: unknown; clientData?: unknown } | null | undefined): string | null {
    if (oauthGrantOfSession(creator) == null) return null;
    const lineage = (creator!.clientData as { oauth?: { lineage?: unknown } }).oauth?.lineage;
    return lineage === 'registry' || lineage === 'cmc' || lineage === 'access' ? lineage : null;
  }

  /** The launch context an OAuth session access records (with its grant), or null. */
  function oauthLaunchOfSession (creator: { type?: unknown; clientData?: unknown } | null | undefined): Record<string, unknown> | null {
    if (oauthGrantOfSession(creator) == null) return null;
    const launch = (creator!.clientData as { oauth?: { launch?: unknown } }).oauth?.launch;
    return launch != null && typeof launch === 'object' && !Array.isArray(launch) ? launch as Record<string, unknown> : null;
  }

  async function createAccess (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    const accessesRepository = storageLayer.accesses;
    if (params.type === 'shared') params.deviceName = null;
    // Mint a routable, platform-unique alias when requested, as the last step
    // before the insert (and give it back if the insert fails). It replaces
    // the username in this access's apiEndpoint so the real username never
    // leaks.
    const wantsAlias = params.randomAlias === true;
    delete params.randomAlias;
    // An OAuth consent bound to one of the account's address aliases: the
    // grant adopts it (set by the consent flow on its own context, never
    // from the request). Only an address alias of this account that no
    // access holds is adopted; it stays the owner's if the insert fails.
    const adopt = (context as MethodContext & { addressAliasToAdopt?: string }).addressAliasToAdopt;
    if (typeof adopt === 'string' && !wantsAlias) {
      const unavailable = () => next(errors.invalidOperation('The address alias cannot be adopted: it is not an unheld address alias of this account.', { reason: ADDRESS_ALIAS_UNAVAILABLE }));
      const ownerId = context.user.id;
      if (ownerId == null || !context.access.isPersonal() || inheritedAlias(context.access) != null) return unavailable();
      try {
        if (!(await addressAliasesOfAccount(ownerId)).includes(adopt)) return unavailable();
        if ((await addressAliasHolders({ id: ownerId, username: context.user.username })).has(adopt)) return unavailable();
      } catch (err) {
        return next(errors.unexpectedError(err));
      }
      params.alias = adopt;
    }
    const usersRepository = wantsAlias ? await getUsersRepository() : null;
    if (usersRepository != null) {
      // Every alias stays held until its access is deleted (an expired access
      // keeps it): bound how many one account may hold.
      const maxAliases = getMaxAliasesPerAccount();
      const held = (await usersRepository.getAliasesForUserId(context.user.id)).length;
      if (held >= maxAliases) {
        return next(errors.invalidOperation(
          'This account already holds ' + held + ' aliases, the most allowed (accesses.maxAliasesPerAccount = ' + maxAliases + '). ' +
          'Delete accesses it no longer uses (an expired access keeps its alias until it is deleted), or create this access without "randomAlias".',
          { maxAliasesPerAccount: maxAliases }
        ));
      }
      params.alias = await usersRepository.mintAlias(context.user.username, context.user.id);
    } else if (inheritedAlias(context.access) != null) {
      // An access created by an aliased one (a pseudonymous OAuth session, an
      // app created with `randomAlias`) carries the same alias: its holder
      // knows the account by that name only, its apiEndpoint shows it, and it
      // is used at it (alias-bound addressing). Not minted: given back only
      // once its last holder is deleted (accessDeletion.ts).
      params.alias = inheritedAlias(context.access)!;
    }
    // An access created by an OAuth session belongs to the session's consent
    // grant, not to the session: it is stamped with the grant
    // (`clientData.oauth.dataGrantId`, server-owned, refused from the body
    // above), so a later change of the grant narrows it, and the grant's
    // withdrawal deletes it, whichever session created it and whether that
    // session still exists. `createdBy` stays the session. It inherits the
    // session's launch context too: the launch follows the session's
    // authority wherever it goes, and its lineage (a creator without one
    // gives none).
    const grantOfCreator = oauthGrantOfSession(context.access);
    if (grantOfCreator != null) {
      const launchOfCreator = oauthLaunchOfSession(context.access);
      const lineageOfCreator = oauthLineageOfSession(context.access);
      params.clientData = {
        ...(params.clientData ?? {}),
        oauth: {
          dataGrantId: grantOfCreator,
          ...(lineageOfCreator != null ? { lineage: lineageOfCreator } : {}),
          ...(launchOfCreator != null ? { launch: launchOfCreator } : {}),
        },
      };
    }
    accessesRepository.insertOne(context.user, params, async function (err: (Error & { isDuplicateIndex: (k: string) => boolean }) | null, newAccess: { id: string; [k: string]: unknown } | undefined) {
      if (err != null && usersRepository != null && params.alias != null) {
        try {
          await usersRepository.releaseAlias(params.alias, context.user.id);
        } catch (releaseErr) {
          getLogger('accesses').warn('accesses.create: the alias of a refused access could not be given back', releaseErr);
        }
      }
      if (err != null) {
        // Duplicate errors
        if (err.isDuplicateIndex('token')) {
          return next(errors.itemAlreadyExists('access', { token: '(hidden)' }));
        }
        if (err.isDuplicateIndex('type') &&
                    err.isDuplicateIndex('name') &&
                    err.isDuplicateIndex('deviceName')) {
          return next(errors.itemAlreadyExists('access', {
            type: params.type,
            name: params.name,
            deviceName: params.deviceName
          }));
        }
        // Any other error
        return next(errors.unexpectedError(err));
      }
      const wire = composeWireAccess(newAccess);
      wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
      result.access = wire;
      if (!platformAccess.isPlatformAccess(newAccess as never)) quotaAdded(context.user.id!, { accesses: 1 });
      // A platform access is invisible to the account's other accesses: no
      // change signal tells them one was created.
      if (!platformAccess.isPlatformAccess(newAccess as never)) {
        pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCESSES_CHANGED);
        notifyScopedAccessChange(context.user.username, wire, 'create');
      }
      // Populate the breach-scope reverse-index from the authoritative stored
      // row (base id, no token). Awaited-but-non-fatal (never rejects).
      reindexAccessNonFatal(context.user.username, newAccess as IndexAccessInput).then(() => next());
    });
  }

  // UPDATE

  // The post-hook writes a local audit event into the relationship's
  // collectors stream when an access is updated outside the CMC handlers
  // (it only uses mall.events.create).
  const cmcAccessesUpdateHook = cmc.createAccessesUpdatePostHook({
    // Runs after the response: nothing is written for an account erased
    // meanwhile.
    mall: guardCmcBackgroundWrites(mall),
    // As the delete hook below: a peer account on this core is reached
    // in-process, any other peer through the guarded peerFetch.
    fetch: localFirstFetch(api, storageLayer, peerFetch),
    timeoutMs: 15_000,
    logger: getLogger('cmc:accesses-update-hook'),
    peerPolicy: cmcPeerPolicy(),
    memberSweep: cmcMemberSweep,
  });

  api.register(
    'accesses.update',
    commonFns.basicAccessAuthorizationCheck,
    setAsideForcedStreamsForUpdate,
    commonFns.getParamsValidation(methodsSchema.update.params),
    // Only the declared updatable fields may change; anything else (type,
    // token, id, createdBy, alias...) is refused, never silently ignored.
    commonFns.catchForbiddenUpdate(accessSchema('update'), false, getLogger('accesses')),
    canonicalizePermissionStreamIdsForUpdate,
    cmcPeerHostAccessGateHook,
    cmcAccessUpdateForgePreventionHook,
    refuseHiddenStreamPermissions,
    delegationAccessUpdateForgePreventionHook,
    platformAccessUpdateForgeHook,
    loadAccessForUpdate,
    cmcAccessUpdateReservedNameGuard,
    checkAccessSizesForUpdate,
    refuseUnknownFeaturePermissionsForUpdate,
    refuseChangedForcedStreamsForUpdate,
    cmcAccessUpdateStampGuardHook,
    delegationAccessesUpdateGuardHook,
    delegationAccessesUpdateMarkerPreserveHook,
    platformAccessUpdateHook,
    dpopBindingUpdateGuard,
    oauthNameUpdateGuard,
    applyAccountStreamsValidationForUpdate,
    refuseAccountFieldNameCollisionForUpdate,
    enforceUpdateChainRules,
    createDataStructureFromUpdatePermissions,
    cleanupUpdatePermissions,
    snapshotAndApplyUpdate,
    reconcileOAuthSessionsOfUpdatedAccess,
    rescopeWebhooksOfUpdatedAccess,
    cmcAccessProvisionAppScopeHook,
    emitUpdateNotifications,
    cmcAccessesUpdatePostHookMiddleware,
    refuseIncompleteNarrowing
  );

  // Mirror of `createDataStructureFromPermissions` for the update path: a
  // permission carrying `defaultName` gets its missing stream created, as on
  // create (personal callers only, like create).
  async function createDataStructureFromUpdatePermissions (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (!context.access.isPersonal() || !Array.isArray(params.update?.permissions)) { return next(); }
    for (const permission of params.update.permissions) {
      try {
        await ensurePermissionStream(context, permission);
      } catch (e) {
        return next(e);
      }
    }
    return next();
  }

  // Mirror of `cleanupPermissions` for the update path. UPDATE accepts the
  // same {defaultName, name} extras as CREATE (the defaultName/name symmetry
  // fix) so callers can pipe `checkApp.checkedPermissions` straight in. The
  // server still doesn't want those app-authorization-UI fields in the
  // stored permission — strip before snapshotAndApplyUpdate persists.
  function cleanupUpdatePermissions (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    if (!params.update || !Array.isArray(params.update.permissions)) {
      return next();
    }
    params.update.permissions.forEach(function (perm: StreamPermission) {
      delete perm.defaultName;
      delete perm.name;
    });
    next();
  }

  /**
   * Fire-and-forget invocation of the CMC accesses.update post-hook.
   * The hook handles its own filtering (skips non-CMC accesses + skips
   * when called inside runWithSuppression) and never throws; an
   * unexpected rejection is logged here, never answered to the caller.
   */
  function cmcAccessesUpdatePostHookMiddleware (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const before = params.targetAccess;
    const after = result?.access;
    if (after != null && context?.user?.id != null) {
      Promise.resolve()
        .then(() => cmcAccessesUpdateHook(context.user.id, before, after, cmcEventNotifierFor(context.user)))
        .catch((err: unknown) => {
          getLogger('cmc:accesses-update-hook').warn('cmc/accessesUpdateHook: uncaught error', {
            error: String((err as Error)?.message ?? err),
          });
        });
    }
    next();
  }

  async function loadAccessForUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    // Composite-id parse + conflict-check. The wire-form `id` is either
    // bare cuid (never-updated access) or `<base>:<serial>`. Look up by
    // base; reject stale composites with 409.
    let ref;
    try {
      ref = parseAccessRef(params.id);
    } catch (e) {
      return next(errors.unknownResource('access', params.id));
    }
    let access: { id: string; type?: string; createdBy?: string; expires?: number | null; [k: string]: unknown } | null = null;
    try {
      access = await fromCallback((cb: NodeCallback) => {
        storageLayer.accesses.findOne(context.user, { id: ref.base }, dbFindOptions, cb);
      });
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    // findOne filters head_id IS NULL + deleted IS NULL, so a soft-deleted
    // access also returns null and is reported as unknownResource, the same
    // as one that never existed. No info leak via differentiated error.
    if (access == null || isHiddenPlatformAccess(context.access, access)) {
      return next(errors.unknownResource('access', params.id));
    }
    const accessSerial = (access.serial == null) ? null : access.serial;
    if ((accessSerial == null && ref.serial != null) ||
        (accessSerial != null && ref.serial !== accessSerial)) {
      return next(errors.staleResource('access', {
        provided: params.id,
        currentSerial: accessSerial
      }));
    }
    if (!(await context.access.canUpdateAccess(access))) {
      return next(errors.forbidden('Your access token has insufficient permissions to update this access.'));
    }
    params.targetAccess = access as AccessLike;
    params.targetBase = ref.base;
    next();
  }

  /**
   * A DPoP key binding (`clientData.dpop`) is written only by the token
   * issuance path and must survive every accesses.update — the update
   * merges `clientData` one level deep and a `null` sub-key removes that
   * key, so without this guard any caller able to update the access could
   * send `{ dpop: null }` (or a null clientData) and silently downgrade a
   * sender-constrained token to Bearer. Rule: when
   * the update touches clientData, the binding (present or absent) must
   * come through unchanged. Defense-in-depth: with uniform enforcement
   * a stolen bound token cannot reach this method in the first place.
   * The whole `clientData.oauth` sub-object is server-owned the same way
   * (a session's link to its consent grant: removing or changing it would let
   * the session outlive a withdrawn grant; a grant's client; a session's
   * launch context, which the extension's hooks trust): when the update
   * touches `oauth`, it must come through unchanged (present or absent).
   * `clientData` is the app's own free-form data otherwise.
   */
  function dpopBindingUpdateGuard (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const updatedClientData = params.update?.clientData as Record<string, unknown> | null | undefined;
    if (updatedClientData === undefined) return next(); // clientData untouched
    const currentClientData = (params.targetAccess as { clientData?: Record<string, unknown> })?.clientData;
    const current = currentClientData?.dpop;
    const updated = updatedClientData == null ? undefined : updatedClientData.dpop;
    if (JSON.stringify(current ?? null) !== JSON.stringify(updated ?? null)) {
      return next(errors.forbidden('The clientData.dpop key cannot be created, changed or removed through accesses.update.'));
    }
    const touchesOauth = updatedClientData === null || Object.prototype.hasOwnProperty.call(updatedClientData, 'oauth');
    if (touchesOauth) {
      const currentOauth = currentClientData?.oauth ?? null;
      const updatedOauth = updatedClientData?.oauth ?? null;
      if (!isDeepStrictEqual(currentOauth, updatedOauth)) {
        return next(errors.forbidden('The clientData.oauth key is written by the OAuth authorization flow only and cannot be created, changed or removed through accesses.update.'));
      }
    }
    next();
  }

  /**
   * The operator client-revoke check keys off an oauth-session access's
   * `name` (`oauth:<clientId>`). Renaming such an access would strip the
   * prefix and dodge the revoke while keeping the granted permissions, so a
   * rename of an `oauth:*` access is rejected. These accesses are server-
   * managed (minted by the token endpoint); a legitimate caller has no reason
   * to rename one.
   */
  function oauthNameUpdateGuard (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const newName = params.update?.name;
    if (newName === undefined) return next(); // name untouched
    const currentName = (params.targetAccess as { name?: unknown })?.name;
    if (typeof currentName === 'string' && currentName.startsWith('oauth:') && newName !== currentName) {
      return next(errors.forbidden('An OAuth-session access (oauth:<clientId>) cannot be renamed.'));
    }
    next();
  }

  async function enforceUpdateChainRules (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const target = params.targetAccess!;
    const updates = params.update;

    // expireAfter → expires (mirrors create semantics).
    if (updates.expireAfter !== undefined) {
      const ea = updates.expireAfter;
      delete updates.expireAfter;
      if (ea == null) {
        updates.expires = null;
      } else if (ea >= 0) {
        updates.expires = timestamp.now() + ea;
      } else {
        return next(errors.invalidParametersFormat('expireAfter cannot be negative.'));
      }
    }

    const wantsPermChange = Array.isArray(updates.permissions);
    const wantsExpiresChange = Object.prototype.hasOwnProperty.call(updates, 'expires');
    if (!wantsPermChange && !wantsExpiresChange) {
      return next();
    }

    const after: { type?: string; permissions?: StreamPermission[]; expires?: number | null; [k: string]: unknown } = Object.assign({}, target, updates);

    try {
      if (target.type === 'shared') {
        // A managed shared access cannot exceed its managing app's scope nor outlive its expiry.
        let managingApp: InstanceType<typeof AccessLogic> | null = null;
        const createdByBase = managingAccessBase(target.createdBy);
        if (createdByBase === context.access.id) {
          managingApp = context.access;
        } else {
          const mgrRow = await fromCallback((cb: NodeCallback) =>
            storageLayer.accesses.findOne(context.user, { id: createdByBase }, null, cb));
          if (mgrRow != null) {
            managingApp = new AccessLogic(context.user.id, mgrRow);
            await managingApp.loadPermissions();
          }
        }
        if (managingApp != null) {
          if (wantsPermChange) {
            // canManageAsChild appends to this array, which is updates.permissions.
            // (The scope rules only: an app that may no longer create
            // accesses still manages the ones it created.)
            const fits = await managingApp.canManageAsChild({
              type: 'shared',
              permissions: after.permissions
            });
            if (!fits) {
              return next(errors.invalidOperation(
                'new permissions exceed managing access scope',
                { managingAccessId: managingApp.id }
              ));
            }
          }
          // no expiry (`expires: null`) outlives any managing expiry
          if (wantsExpiresChange && managingApp.expires != null &&
              (after.expires == null || after.expires > managingApp.expires)) {
            return next(errors.invalidOperation(
              'expires cannot be later than the managing access.',
              { parentExpires: managingApp.expires, requestedExpires: after.expires }
            ));
          }
        }
      }
      if (target.type === 'app') {
        // The owner hands an app at most what the user policy gives it on
        // the managed store (an app is updated by the personal access only).
        if (wantsPermChange && context.access.isPersonal() &&
            !(await context.access.canManageAsChild({ type: 'app', permissions: after.permissions }))) {
          return next(errors.invalidOperation(
            'new permissions exceed what the account holder may grant on the managed store',
            { managingAccessId: context.access.id }
          ));
        }
        // An expiry that a managed shared access would outlive is
        // refused. A narrower scope is not: the managed shared accesses are
        // narrowed with the app access once it is written (or deleted when
        // nothing is left), see reconcileOAuthSessionsOfUpdatedAccess.
        const allAccesses = await fromCallback((cb: NodeCallback) =>
          storageLayer.accesses.find(context.user, {}, null, cb));
        const managed = (allAccesses || []).filter((a: { id: string; type?: string; createdBy?: string }) =>
          a.type === 'shared' && a.id !== target.id &&
          typeof a.createdBy === 'string' &&
          managingAccessBase(a.createdBy) === target.id);
        const offendingChildren: string[] = [];
        for (const child of managed) {
          // a child without expiry outlives the new expiry too
          if (wantsExpiresChange && after.expires != null &&
              (child.expires == null || child.expires > after.expires)) {
            offendingChildren.push(child.id);
          }
        }
        if (offendingChildren.length > 0) {
          return next(errors.invalidOperation(
            'expires: a shared access it manages would outlive it',
            { offendingChildren }
          ));
        }
      }
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    // The stored forced streams are server-owned: a new permission set keeps
    // them (next to the creator's, which canManageAsChild may have added).
    if (wantsPermChange) {
      const permissions = updates.permissions as unknown[];
      for (const entry of storedForcedStreams(target)) {
        if (!permissions.some((p) => isDeepStrictEqual(p, entry))) permissions.push(entry);
      }
    }
    next();
  }

  async function snapshotAndApplyUpdate (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const target = params.targetAccess!;
    const baseId = params.targetBase;
    const updates = params.update;
    const accessesRepository = storageLayer.accesses;
    const newSerial = ((target.serial == null) ? 0 : target.serial) + 1;
    // Defence in depth: write only the updatable fields, whatever reached here.
    const alterable: string[] = accessSchema('update').alterableProperties ?? [];
    const update: { serial?: number; modifiedBySerial?: number | null; [k: string]: unknown } = {};
    for (const key of Object.keys(updates)) {
      if (alterable.includes(key)) update[key] = (updates as Record<string, unknown>)[key];
    }
    update.serial = newSerial;
    context.updateTrackingProperties(update);
    update.modifiedBySerial = (context.access?.serial == null) ? null : context.access.serial;

    let headWriteAttempted = false;
    let failure: unknown = null;
    try {
      // 1. The current head becomes a history row and is updated, together,
      // only while it is at the serial this call was checked against.
      headWriteAttempted = true;
      const written = await fromCallback((cb: NodeCallback) =>
        accessesRepository.updateVersioned(context.user, { id: baseId, serial: target.serial ?? null }, update, cb));
      // 2. Re-read the new head.
      const newHead = await fromCallback((cb: NodeCallback) =>
        accessesRepository.findOne(context.user, { id: baseId }, dbFindOptions, cb));
      if (written == null) {
        // Updated (or deleted) by another call since: as if it had been then.
        return next(newHead == null
          ? errors.unknownResource('access', params.id)
          : errors.staleResource('access', { provided: params.id, currentSerial: newHead.serial ?? null }));
      }
      if (newHead == null) throw new Error('head row missing after update');
      // 3. Compose wire-form access (composite id + createdBy/modifiedBy
      // refs, internal serial fields stripped).
      const wire = composeWireAccess(newHead);
      wire.apiEndpoint = ApiEndpoint.buildForAccess(wire, context.user.username);
      result.__updateNotification = { baseId: baseId!, serial: newSerial, compositeId: wire.id! };
      result.access = launchForCaller(context.access.isPersonal(), mayShowCredentials(context, newHead) ? wire : withoutCredentials(wire));
      // Refresh the breach-scope reverse-index from the authoritative new head
      // (stateless full-row write; keyed by the base id). Non-fatal — never
      // rejects, so it cannot trip the surrounding catch.
      await reindexAccessNonFatal(context.user.username, newHead as IndexAccessInput);
    } catch (err) {
      failure = err;
    }

    // 4. Cache invalidation, unconditional like delete once the head write
    // was attempted, even when a later step failed (the write may have
    // committed): a concurrent request may re-cache the pre-update row during
    // the write (the expiry chain reads a managing access's `expires` from
    // this cache).
    if (headWriteAttempted) cache.unsetAccessLogic(context.user.id, { id: baseId!, token: target.token });
    if (failure != null) {
      // A rename onto another live access: refused as accesses.create refuses it.
      const dup = failure as { isDuplicateIndex?: (k: string) => boolean };
      if (typeof dup.isDuplicateIndex === 'function' &&
          dup.isDuplicateIndex('type') && dup.isDuplicateIndex('name') && dup.isDuplicateIndex('deviceName')) {
        return next(errors.itemAlreadyExists('access', {
          type: target.type,
          name: Object.prototype.hasOwnProperty.call(update, 'name') ? update.name : target.name,
          deviceName: Object.prototype.hasOwnProperty.call(update, 'deviceName') ? update.deviceName : target.deviceName
        }));
      }
      return next(errors.unexpectedError(failure));
    }
    next();
  }

  /**
   * An OAuth consent grant (registry client or CMC) whose permissions changed
   * re-cuts its live sessions at once: a narrowing reaches the apps now, not
   * at their next refresh. A session left with no reach is deleted, and its
   * refresh chain with it; then the accesses its sessions created are
   * narrowed (or deleted when left with no reach). An access no session names
   * as its grant is untouched. Non-fatal: the update stands; each row that
   * fails is logged (a session is re-cut at its next refresh, a created
   * access at the grant's next change or its expiry).
   */
  async function reconcileOAuthSessionsOfUpdatedAccess (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    // The update is written: its audit row names the access.
    context.auditIntegrityPayload = { accessId: params.targetBase! };
    // The sessions obtained by exchanging this access (a shared access) end
    // when its permissions or its expiry change: their client exchanges again
    // for a session cut to the access as it now stands. Before the re-cut
    // below, which would otherwise meet them stream by stream.
    if (params.targetAccess?.type === 'shared' &&
        (Array.isArray(params.update?.permissions) || Object.prototype.hasOwnProperty.call(params.update ?? {}, 'expires'))) {
      try {
        await deleteAccessExchangeSessionsOf(context.user, params.targetBase!);
      } catch (err) {
        getLogger('accesses').error(`sessions obtained by exchanging access ${params.targetBase} not deleted after its update ` +
          `(they keep the previous reach until the access changes again or they expire): ${(err as Error).message}`);
      }
    }
    const updated = params.update?.permissions;
    // Run for the same set too: an update sent again finishes a narrowing an
    // earlier one left undone.
    if (!Array.isArray(updated)) return next();
    try {
      const outcome = await reconcileSessionsOfGrant(context.user, params.targetBase!, { managed: true, source: 'account' });
      params.narrowingFailed = outcome.failed;
    } catch (err) {
      getLogger('accesses').warn(`OAuth sessions of access ${params.targetBase} not re-cut after its update: ${(err as Error).message}`);
      params.narrowingFailed = [params.targetBase!];
    }
    next();
  }

  /**
   * Last: an update written whose managed accesses could not all be narrowed
   * with it is answered as an error (the access is updated; sending the same
   * update again, with the new id, narrows them).
   */
  function refuseIncompleteNarrowing (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const failed = params.narrowingFailed ?? [];
    if (failed.length === 0) return next();
    return next(errors.invalidOperation('The access is updated, but ' + failed.length +
      ' access(es) created through it could not be narrowed with it: send the update again with its new id.',
    { id: 'managed-accesses-not-narrowed', accessIds: failed }));
  }

  /**
   * The scopes of the updated access's webhooks were resolved against its
   * permissions when they were set: resolve them again against the updated
   * access. A scope now out of reach is dropped; a webhook left with none is
   * deactivated (never turned into an unscoped one). Non-fatal: the access
   * update stands (an unusable access deactivates its webhooks at fire time).
   */
  async function rescopeWebhooksOfUpdatedAccess (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    const baseId = params.targetBase!;
    try {
      await rescopeWebhooksOfAccess(context.source, context.user, { id: baseId, token: params.targetAccess!.token as string | undefined }, webhooksRepository, storageLayer);
    } catch (err) {
      getLogger('accesses').warn(`webhooks of access ${baseId} not re-scoped after its update: ${(err as Error).message}`);
    }
    next();
  }

  function emitUpdateNotifications (context: MethodContext, params: AccessesUpdateParams, result: AccessesUpdateResult, next: MethodNext) {
    // A platform access is invisible to the account's other accesses: no change signal.
    if (platformAccess.isPlatformAccess(params.targetAccess as never)) {
      delete result.__updateNotification;
      return next();
    }
    // Coarse-grained event — existing subscribers refetch on any access
    // change. String payload matches the legacy create/delete shape so
    // `Manager.pubsubMessageToSocket` translates it to `accessesChanged`.
    pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_ACCESSES_CHANGED);
    notifyScopedAccessChange(context.user.username, result.access, 'update');
    // Fine-grained event — payload is a structured `{ type, … }` object
    // so socket.io can forward both the event name (via type) and the
    // data fields (accessId, serial) to subscribers.
    const notification = result.__updateNotification!;
    pubsub.notifications.emit(context.user.username, {
      type: pubsub.ACCESS_UPDATED,
      accessId: notification.compositeId,
      serial: notification.serial
    });
    delete result.__updateNotification;
    next();
  }

  // DELETION

  // CMC post-delete hook: forwards a `consent/revoke-cmc` to the
  // counterparty when a CMC relationship access is removed by a plain
  // accesses.delete (e.g. a generic "connected apps" UI), so consent
  // withdrawal is observable by the peer regardless of the revocation
  // path. CMC's own teardown deletes via mall (not this route), so the
  // hook never double-fires for helper-driven revokes.
  // A peer account hosted on this core is reached in-process (localFirstFetch),
  // not through the core's own public URL; any other peer through the guarded
  // peerFetch (refused private destinations; tests route it to their shim).
  const cmcDeliveryFetch = localFirstFetch(api, storageLayer, peerFetch);
  const cmcAccessesDeleteHook = cmc.createAccessesDeletePostHook({
    // The composed CMC mall (with `.accesses` and `.events`) lets the hook mark
    // the invite a deleted relationship descends from as revoked (local
    // bookkeeping) alongside the peer notify. Guarded, as the hook runs after
    // the response: nothing is written for an account erased meanwhile.
    mall: await buildBackgroundMallForCmc(),
    fetch: cmcDeliveryFetch,
    timeoutMs: 15_000,
    logger: getLogger('cmc:accesses-delete-hook'),
    memberSweep: cmcMemberSweep,
    sweepReason: 'accesses.delete',
    enqueueRetries: config.get('cmc:retryLoop:enabled') === true,
    // A notice the account's own queue refuses (account erased meanwhile).
    deletionOutbox: { insert: async (row: DeletionNoticeRow) => (await getDeletionNoticesLocal()).insert(row) },
  });

  // Account deletion: the account's CMC relationship accesses are erased with
  // it, without passing through accesses.delete, so the hook above would never
  // tell the counterparties. The same revocation is sent for each of them
  // (the peer then deletes the access it holds for this account: the data
  // grant given to it, or its back-channel to it). Built WITHOUT the mall: the
  // local bookkeeping writes the account's own events, which are being erased,
  // and so is the account's retry queue: a notice the peer cannot take during
  // the in-request attempts goes to the core's deletion outbox instead, which
  // outlives the account (drained by the retry loop). Awaited within a bound
  // by the teardown (trackTeardownDelivery): a slow peer holds the deletion a
  // few seconds at most.
  const cmcAccountDeletionNotice = cmc.createAccessesDeletePostHook({
    fetch: cmcDeliveryFetch,
    timeoutMs: 15_000,
    logger: getLogger('cmc:account-deletion'),
    enqueueRetries: config.get('cmc:retryLoop:enabled') === true,
    deletionOutbox: { insert: async (row: DeletionNoticeRow) => (await getDeletionNoticesLocal()).insert(row) },
  });
  setDeletionTeardownStep('cmc', async function revokeCmcRelationshipsOfDeletedAccount (account: { id: string }) {
    const all = (await mallForCmc.accesses.get(account.id, {})) as AccessLike[];
    // Counterparty grants and the memberships of a group account alike.
    const relationships = (all || []).filter((a) => a?.deleted == null &&
      cmc.RELATIONSHIP_ROLES.includes((a?.clientData as { cmc?: { role?: unknown } } | null | undefined)?.cmc?.role));
    if (relationships.length === 0) return;
    // A group account: what its memberships minted on patient cores is
    // deleted through the grants NOW, before anything is erased (one ledger
    // read, nothing written to the account, a short timeout per call), so
    // the children die even against a patient core that does not cascade.
    try {
      await cmcMemberSweep.sweepErasedAccount(account.id, relationships);
    } catch (err: unknown) {
      getLogger('cmc:account-deletion').warn('cmc: the member sweep of a deleted account failed (its children expire on their own)', {
        error: String((err as Error)?.message ?? err),
      });
    }
    trackTeardownDelivery(Promise.resolve()
      .then(() => cmcAccountDeletionNotice(account.id, relationships))
      .catch((err: unknown) => {
        getLogger('cmc:account-deletion').warn('cmc: revocation notices of a deleted account failed', {
          error: String((err as Error)?.message ?? err),
        });
      }));
  });

  api.register(
    'accesses.delete',
    commonFns.getParamsValidation(methodsSchema.del.params),
    checkAccessForDeletion,
    findRelatedAccesses,
    delegationAccessesDeleteGuardHook,
    deleteAccesses,
    cmcAccessesDeletePostHookMiddleware
  );

  /**
   * Fire-and-forget invocation of the CMC accesses.delete post-hook
   * (same pattern as the accesses.update one). The hook filters
   * non-CMC accesses itself and never throws; failures are logged.
   */
  function cmcAccessesDeletePostHookMiddleware (context: MethodContext, params: AccessesDeleteParams, result: AccessesDeleteResult, next: MethodNext) {
    const deleted: AccessLike[] = [];
    if (params.accessToDelete != null) deleted.push(params.accessToDelete);
    if (Array.isArray(params.relatedAccessesToDelete)) deleted.push(...params.relatedAccessesToDelete);
    if (deleted.length > 0 && context?.user?.id != null) {
      // The hook may change the user's events (the invite stamped revoked,
      // the withdrawal on the accept event) after this call answered: tell
      // the user's listeners, as the CMC dispatch does for its stamps.
      const notifyEventChanged = cmcEventNotifierFor(context.user);
      Promise.resolve()
        .then(() => cmcAccessesDeleteHook(context.user.id, deleted, notifyEventChanged))
        .catch((err: unknown) => {
          getLogger('cmc:accesses-delete-hook').warn('cmc/accessesDeleteHook: uncaught error', {
            error: String((err as Error)?.message ?? err),
          });
        });
    }
    next();
  }

  async function checkAccessForDeletion (context: MethodContext, params: AccessesDeleteParams, result: AccessesDeleteResult, next: MethodNext) {
    const accessesRepository = storageLayer.accesses;
    const currentAccess = context.access;
    if (currentAccess == null) { return next(new Error('AF: currentAccess cannot be null.')); }
    // Parse composite id + serial conflict-check (mirrors update).
    let ref;
    try {
      ref = parseAccessRef(params.id);
    } catch (e) {
      return next(errors.unknownResource('access', params.id));
    }
    let access: { id: string; type?: string; createdBy?: string; [k: string]: unknown } | null = null;
    try {
      access = await fromCallback((cb: NodeCallback) => {
        accessesRepository.findOne(context.user, { id: ref.base }, dbFindOptions, cb);
      });
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (access == null || isHiddenPlatformAccess(currentAccess, access)) { return next(errors.unknownResource('access', params.id)); }
    const accessSerial = (access.serial == null) ? null : access.serial;
    // An access deleting itself by its base id raises no concurrency question:
    // it is the head the token stands for, whatever its serial.
    const selfByBaseId = ref.serial == null && access.id === currentAccess.id;
    if (!selfByBaseId && ((accessSerial == null && ref.serial != null) ||
        (accessSerial != null && ref.serial !== accessSerial))) {
      return next(errors.staleResource('access', {
        provided: params.id,
        currentSerial: accessSerial
      }));
    }
    if (!(await currentAccess.canDeleteAccess(access))) {
      return next(errors.forbidden('Your access token has insufficient permissions to ' +
                'delete this access.'));
    }
    // Subsequent stages address the access by its bare base id (storage
    // doesn't accept composite ids).
    params.id = ref.base;
    params.accessToDelete = (access ?? undefined) as AccessLike | undefined;
    next();
  }

  async function findRelatedAccesses (context: MethodContext, params: AccessesDeleteParams, result: AccessesDeleteResult, next: MethodNext) {
    const accessToDelete = params.accessToDelete!;
    const accessesRepository = storageLayer.accesses;
    // Deleting a personal access does NOT delete the app/shared accesses it
    // created — the user keeps the apps they granted while logged in. Only
    // app/shared deletes cascade to descendants.
    if (accessToDelete.type === 'personal') {
      return next();
    }
    // Matched on the access id inside `createdBy`, not on the whole value: an
    // access created under a caller id is recorded as `<id> <callerId>`.
    let accesses: AccessLike[] = [];
    try {
      accesses = await fromCallback((cb: NodeCallback) => {
        accessesRepository.find(context.user, {}, dbFindOptions, cb);
      });
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    accesses = managedAccessesOf(accesses, params.id, timestamp.now());
    if (accesses.length === 0) { return next(); }
    result.relatedDeletions = accesses.map((a) => ({ id: a.id! }));
    params.relatedAccessesToDelete = accesses;
    next();
  }

  /**
   * The deletion itself: helpers/accessDeletion.ts, shared with the plugins'
   * teardowns (every CMC and delegation delete goes through it, so a consent
   * withdrawn through any path leaves the same deletion record, webhook
   * cascade, alias release and breach-scope tombstone as this route).
   */
  async function deleteAccesses (context: MethodContext, params: AccessesDeleteParams, result: AccessesDeleteResult, next: MethodNext) {
    let outcome;
    try {
      outcome = await deleteAccessChain(context.user, {
        id: params.id,
        accessToDelete: params.accessToDelete ?? null,
        relatedAccessesToDelete: params.relatedAccessesToDelete ?? [],
      });
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    if (outcome.relatedDeletions.length > 0) result.relatedDeletions = outcome.relatedDeletions;
    context.auditIntegrityPayload = {
      accessId: params.id,
      ...(outcome.relatedDeletions.length > 0 ? { related: outcome.relatedDeletions.map((r: { id: string }) => r.id) } : {})
    };
    params.relatedAccessesToDelete = outcome.relatedAccessesToDelete as AccessLike[];
    result.accessDeletion = { id: params.id };
    next();
  }

  // OTHER METHODS

  api.register(
    'accesses.checkApp',
    commonFns.basicAccessAuthorizationCheck,
    refuseUnknownFeaturePermissionsForCheckApp,
    commonFns.getParamsValidation(methodsSchema.checkApp.params),
    checkAccessSizesForCheckApp,
    canonicalizePermissionStreamIdsForCheckApp,
    refuseHiddenStreamPermissions,
    checkApp
  );

  function refuseUnknownFeaturePermissionsForCheckApp (context: MethodContext, params: AccessesCheckAppParams, result: AccessesCheckAppResult, next: MethodNext) {
    next(unknownFeaturePermissionError(params?.requestedPermissions));
  }

  // Same rewrite (and duplicate refusal) as accesses.create: the stored access
  // carries canonical ids, so the match, `checkedPermissions` (sent back to
  // create or update) and the stream lookups must reason on them too, or a
  // `:local:<id>` request would never match the `<id>` it was stored as.
  function canonicalizePermissionStreamIdsForCheckApp (context: MethodContext, params: AccessesCheckAppParams, result: AccessesCheckAppResult, next: MethodNext) {
    canonicalizeStreamPermissions(params.requestedPermissions);
    next(duplicateStreamPermissionError(params.requestedPermissions));
  }

  function checkApp (context: MethodContext, params: AccessesCheckAppParams, result: AccessesCheckAppResult, next: MethodNext) {
    const accessesRepository = storageLayer.accesses;
    const query = {
      type: 'app',
      name: params.requestingAppId,
      deviceName: params.deviceName || null
    };
    accessesRepository.findOne(context.user, query, dbFindOptions, function (err: Error | null, found: AccessLike | null) {
      if (err != null) { return next(errors.unexpectedError(err)); }
      // A platform access never matches, nor shows as the mismatching one.
      const access = isHiddenPlatformAccess(context.access, found) ? null : found;
      // Do we have a match? (A delegate only matches app accesses it created:
      // otherwise the flow creates its own, removed with the delegation.)
      const usable = access != null && mayShowCredentials(context, access);
      if (usable && accessMatches(access, params.requestedPermissions, params.clientData)) {
        result.matchingAccess = launchForCaller(context.access.isPersonal(), composeWireAccess(access));
        return next();
      }
      // No, we don't have a match. Return other information:
      if (access != null) {
        const wire = composeWireAccess(access);
        result.mismatchingAccess = launchForCaller(context.access.isPersonal(), usable ? wire : withoutCredentials(wire));
      }
      checkPermissions(context, params.requestedPermissions, function (err: Error | null, checkedPermissions?: StreamPermission[] | null, checkError?: unknown) {
        if (err != null) { return next(err); }
        result.checkedPermissions = checkedPermissions ?? undefined;
        if (checkError != null) {
          result.error = checkError;
        }
        next();
      });
    });
  }

  // An access the delegation plugin keeps for a relationship (control and
  // notify channels, a pending invite's capability, the delegate token) is an
  // internal credential: its token is shown to that access itself only, to
  // no other caller of the account (a delegate could otherwise remove its own
  // record of a delegation with the notify credential, an account act with
  // its delegate's token). An access a delegate granted is not concerned.
  // A delegated personal access (account delegation) sees the credentials of
  // itself and of the accesses it created only: the owner's own tokens (login
  // sessions, apps, shares) are not handed to a delegate, and would outlive it.
  function mayShowCredentials (context: MethodContext, access: { id?: unknown; createdBy?: unknown; clientData?: unknown }): boolean {
    const caller = context.access;
    if (delegation.isPluginOwnedMarker(access) && access.id !== caller?.id) return false;
    if (caller == null || caller.type !== 'personal' || delegation.isGenuineLoginAccess(caller)) return true;
    if (access.id === caller.id) return true;
    return typeof access.createdBy === 'string' && managingAccessBase(access.createdBy) === caller.id;
  }

  function withoutCredentials<T extends { token?: unknown; apiEndpoint?: unknown; clientData?: unknown }> (wire: T): T {
    delete wire.token;
    delete wire.apiEndpoint;
    // A consent (CMC) relationship access keeps the counterparty's endpoints
    // in `clientData.cmc` (`counterparty.apiEndpoint`,
    // `backChannelApiEndpoint`), tokens included: those are credentials to
    // the peer's data and go with the access's own. Every URL user part
    // inside clientData is removed (a copy: the row may be cached); host and
    // path still say which endpoint is meant.
    if (wire.clientData != null) wire.clientData = withoutCredentialUrls(wire.clientData);
    return wire;
  }

  // Whether the given app access matches the request: same permissions, same
  // clientData, not expired.
  //
  function accessMatches (access: AccessLike, requestedPermissions: StreamPermission[], clientData?: Record<string, unknown> | null) {
    if (access == null ||
            access.type !== 'app' ||
            access.permissions == null) {
      return false;
    }
    // Ignore the permissions AccessLogic injects into every non-personal
    // access at load time — ':_system:account' (none) and
    // ':_audit:access-<id>' (read, selfAudit). They are not part of what the
    // app requested, so counting them would make every existing app access
    // report as mismatching (the requesting app re-prompts for consent on
    // every sign-in). Shared with the auth-request consent check, which
    // needs the same subtraction for the same reason.
    const accessPerms = withoutInjectedPermissions(access.permissions, access.id) as StreamPermission[];
    const requestedPerms = withoutInjectedPermissions(requestedPermissions, access.id) as StreamPermission[];
    if (accessPerms.length !== requestedPerms.length) {
      return false;
    }
    // If the access is there but is expired, we consider it a mismatch.
    if (isAccessExpired(access)) { return false; }
    // Compare permissions: stream entries by stream id and level, feature
    // entries (no stream id) by feature and setting.
    for (const accessPerm of accessPerms) {
      if (!requestedPerms.some((reqPerm) => samePermission(accessPerm, reqPerm))) {
        return false;
      }
    }
    // Compare clientData (treat null and undefined as equivalent). The
    // lineage marker the server stamps on an access granted through a
    // delegation is not the app's data: leave it out, so such an access
    // matches exactly as the same grant made by the account owner would.
    let accessClientData = (access.clientData ?? null) as Record<string, unknown> | null;
    const marker = accessClientData?.delegation as { kind?: unknown } | undefined;
    if (marker?.kind === 'delegated-child') {
      const { delegation: _marker, ...appData } = accessClientData!;
      accessClientData = Object.keys(appData).length > 0 ? appData : null;
    }
    if (!isDeepStrictEqual(accessClientData, clientData ?? null)) {
      return false;
    }
    return true;
    function samePermission (a: Permission, b: Permission): boolean {
      if ('feature' in a || 'feature' in b) {
        return 'feature' in a && 'feature' in b && a.feature === b.feature && a.setting === b.setting;
      }
      return a.streamId === b.streamId && a.level === b.level;
    }
  }

  // Iterates over the given permissions, replacing `defaultName` properties
  // with the actual `name` of existing streams. When defined, the callback's
  // `checkError` param signals issues with the requested permissions.
  //
  function checkPermissions (context: MethodContext, permissions: StreamPermission[], callback: (err: Error | null, checked?: StreamPermission[] | null, checkError?: unknown) => void) {
    // modify permissions in-place, assume no side fx
    const checkedPermissions = permissions;
    let checkError: unknown = null;
    let i = 0;
    function nextPermission (err?: unknown) {
      if (err != null) {
        return err instanceof APIError
          ? callback(err as Error)
          : callback(errors.unexpectedError(err));
      }
      if (i >= checkedPermissions.length) return callback(null, checkedPermissions, checkError);
      checkPermission(checkedPermissions[i++], nextPermission);
    }
    nextPermission();

    function checkPermission (permission: StreamPermission, done: (err?: unknown) => void) {
      // a feature entry names no stream: nothing to resolve
      if ('feature' in permission) return done();
      if (permission.streamId === '*') {
        // cleanup ignored properties just in case
        delete permission.defaultName;
        return done();
      }
      if (permission.level === 'none') {
        // A `none` entry withholds a stream: it never creates one, so it needs
        // no `defaultName` (any given is dropped) and no name screening. It
        // carries the stream's name when that stream exists.
        delete permission.defaultName;
        (async () => {
          try {
            const existingStream = await mall.streams.getOneWithNoChildren(context.user.id, permission.streamId);
            if (existingStream != null) permission.name = existingStream.name;
            done();
          } catch (err) {
            done(err);
          }
        })();
        return;
      }
      if (permission.defaultName == null) {
        return done(errors.invalidParametersFormat("The parameters' format is invalid.", 'The permission for stream "' +
                    permission.streamId +
                    '" (and maybe others) is ' +
                    'missing the required "defaultName".'));
      }
      (async () => {
        try {
          // checkId
          const existingStream = await mall.streams.getOneWithNoChildren(context.user.id, permission.streamId);
          if (existingStream != null) {
            permission.name = existingStream.name;
            delete permission.defaultName;
          }
          // checkSimilar
          if (existingStream == null) {
            // the stream the flow would create must not be named like an account field
            const accountStreamId = accountStreamIdForBareName(permission.streamId);
            if (accountStreamId != null) return done(accountFieldNameCollision(permission.streamId, accountStreamId));
            // new streams are created at "root" level so we check the children's name of root (id)
            const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(permission.streamId);
            const rootStreams = await mall.streams.get(context.user.id, {
              storeId,
              state: 'all',
              includeTrashed: true
            });
            const rootStreamsNames = rootStreams.map((stream: { name: string }) => stream.name);
            const defaultBaseName = permission.defaultName;
            for (let suffixNum = 1; rootStreamsNames.indexOf(permission.defaultName) !== -1; suffixNum++) {
              permission.defaultName = `${defaultBaseName} (${suffixNum})`;
              checkError = produceCheckError();
            }
          }
          done();
        } catch (err) {
          done(err);
        }
      })();
    }

    function produceCheckError () {
      return {
        id: ErrorIds.ItemAlreadyExists,
        message: 'One or more requested streams have the same names as existing streams ' +
                    'with different ids. The "defaultName" of the streams concerned have been updated ' +
                    'with valid alternative proposals.'
      };
    }
  }

  // Centralises the check for access expiry; yes, this should be part of some
  // business model about accesses. There is one more such check in MethodContext,
  // called `checkAccessValid`.
  //
  function isAccessExpired (access: { expires?: number | null }, nowParam?: number) {
    const now = nowParam || timestamp.now();
    return access.expires != null && now > access.expires;
  }

  // The audit record names the access version by its key only: the hash
  // covers the token, so a copy of it in the audit storage would be an
  // offline oracle for a weak token. The hash is read from that version's
  // row, where it is stored sealed.
  function addIntegrityToContext (context: MethodContext, params: AccessesCreateParams, result: AccessesCreateResult, next: MethodNext) {
    if (result?.access?.integrity != null) {
      context.auditIntegrityPayload = {
        key: integrity.accesses.key(result.access)
      };
      if (process.env.NODE_ENV === 'test' &&
                integrity.accesses.isActive) {
        // double check integrity when running tests only
        if (result.access.integrity !== integrity.accesses.hash(result.access)) {
          return next(new Error('integrity mismatch ' + JSON.stringify(result.access)));
        }
      }
    }
    next();
  }
}
