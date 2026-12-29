/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { MethodNext } from './_types.ts';
import type { MethodContext as BaseMethodContext } from 'business/src/MethodContext.ts';
import { createStreamDeleteNotifier } from './helpers/streamDeleteNotifications.ts';
import type { NotifiedEvent } from './helpers/eventChangeNotifications.ts';
const require = createRequire(import.meta.url);
const { getUsersRepository } = require('business/src/users/index.ts');
const errors = require('errors').factory;
const cmc = require('cmc');
const delegation = require('delegation');
const sharedSecrets = require('shared-secrets');
const emailsGuards = require('business/src/emails/guards.ts');
const { isHiddenStreamId, isShownInListing, pruneStreamsNotShown } = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');
const { MANAGED_STORE_ID, MANAGED_STORE_ROOT, isManagedStream } = require('business/src/accesses/managedStorePolicy.ts');
const { isComputableStreamId } = require('business/src/accesses/computableEventIds.ts') as typeof import('business/src/accesses/computableEventIds.ts');
const commonFns = require('./helpers/commonFunctions.ts');
const { buildMallForCmc, buildBackgroundMallForCmc, cmcReservedRecoveryDeps } = require('./helpers/cmcMall.ts');
const { buildMemberSweep } = require('./helpers/cmcMemberSweep.ts');
const methodsSchema = require('../schema/streamsMethods.ts');
const streamSchema = require('../schema/stream.ts').default;
const slugify = require('utils').slugify;
const string = require('./helpers/string.ts');
const utils = require('utils');
const treeUtils = utils.treeUtils;
const { APIError } = require('errors/src/APIError.ts');
const { getLogger, ready } = require('@pryv/boiler');
const logger = getLogger('methods:streams');
const { getMall, storeDataUtils } = require('mall');
const { pubsub } = require('messages');
const { getStorageLayer } = require('storage');
const WebhooksRepository = require('business').webhooks.Repository;
const { rescopeUserWebhooks } = require('./helpers/webhookScopes.ts');
const { deleteAccessExchangeSessionsOfAccount } = require('./helpers/oauthSessionReconcile.ts') as typeof import('./helpers/oauthSessionReconcile.ts');
const { measureTree, streamTreeLimitError: sharedStreamTreeLimitError } = require('./helpers/streamLimits.ts');
const { readAccountLimits, fieldRefusal, mergedMap } = require('./helpers/accountLimits.ts') as typeof import('./helpers/accountLimits.ts');
const Readable = require('stream').Readable;

// Scoped notifications: structured stream-change signal carrying the changed
// stream id + parentId. Matching either against a scope's expanded stream set
// lets a notification engine catch changes to watched streams and newly-created
// children of a watched parent. Additive: the coarse USERNAME_BASED_STREAMS_CHANGED
// signal is untouched.
function notifyScopedStreamChange (username: string, stream: { id?: string; parentId?: string | null } | null | undefined, changeType: string): void {
  if (stream?.id == null) return;
  pubsub.scopedNotifications.emit(username, {
    kind: 'streams',
    changeType,
    stream: { id: stream.id, parentId: stream.parentId ?? null }
  });
}
// Scratchpad fields the streams middleware chain stashes on the context,
// named and typed (populated mid-chain, hence all optional).
type MethodContext = BaseMethodContext & {
  stream?: import('mall/src/types.ts').StoredStream | null;
  streamToDeleteAndDescendantIds?: string[];
};
type StreamLike = {
  id?: string;
  name?: string;
  parentId?: string | null;
  clientData?: Record<string, unknown> | null;
  children?: StreamLike[];
  trashed?: boolean;
  deleted?: number;
  [k: string]: unknown;
};
type StreamsParams = { id?: string; parentId?: string | null; includeDeletionsSince?: number | null; state?: string; expandChildren?: boolean; update?: Partial<StreamLike>; mergeEventsWithParent?: boolean | null; [k: string]: unknown };
type StreamsResult = { streams?: StreamLike[]; stream?: StreamLike; streamDeletions?: Array<{ id: string }>; addStream?: (name: string, stream: unknown, isArray?: boolean) => void; [k: string]: unknown };

export default async function (api: { register (...args: unknown[]): unknown }) {
  const config = await ready();
  // Lazy getter instead of slice capture.
  const getUpdates = () => config.get('updates');
  const mall = await getMall();
  const storageLayer = await getStorageLayer();
  const webhooksRepository = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);
  // Webhook scopes are resolved to a set of streams: resolve them again after
  // the tree changed (non-fatal, logged).
  async function rescopeWebhooks (context: MethodContext): Promise<void> {
    try {
      await rescopeUserWebhooks(context.source, { id: context.user.id, username: context.user.username }, webhooksRepository, storageLayer);
    } catch (err) {
      logger.warn('webhook scopes not resolved again after a stream change: ' + (err as Error).message);
    }
  }
  // Stream tree bounds (limits.streams), for the local store only: other
  // stores keep their own trees. Adding `addedCount` streams with a subtree
  // `addedHeight` levels deep under `parentStreamId` (null = the root).
  function streamTreeLimitError (userId: string, storeId: string, parentStreamId: string | null, addedHeight: number, addedCount: number) {
    return sharedStreamTreeLimitError(mall, (key: string) => config.get(key), userId, storeId, parentStreamId, addedHeight, addedCount);
  }
  /**
   * Whether a managed stream named as a parent is answered as an absent one
   * to this access (no existence oracle): withheld from it (see
   * AccessLogic.isManagedStreamWithheld), or absent, decided before any
   * permission check (an absent id takes the store root's level in a walk,
   * which would otherwise tell it apart from an existing stream holding
   * `none`). Platform accesses and the store root keep the normal order.
   */
  async function managedParentHidden (context: MethodContext, streamId: unknown): Promise<boolean> {
    if (typeof streamId !== 'string' || !isManagedStream(streamId) || context.access.isPlatformAccess()) return false;
    const canonicalId = storeDataUtils.canonicalStreamId(streamId);
    if (canonicalId === MANAGED_STORE_ROOT) return false;
    if (await context.access.isManagedStreamWithheld(canonicalId)) return true;
    return (await context.streamForStreamId(canonicalId, null)) == null;
  }
  /**
   * The managed store root named as `parentId` by an access that is no
   * platform access and cannot list the root itself, but can list streams
   * below it (the user policy, for an access the holder created capped by
   * it, without a store-root entry): listed, the answer holding only those
   * streams (see `readableManagedSubtrees`). Nothing is widened: an access
   * that can list nothing there is refused as before.
   */
  async function managedRootPartlyListable (context: MethodContext, streamId: string): Promise<boolean> {
    if (!isManagedStream(streamId) || context.access.isPlatformAccess()) return false;
    if (storeDataUtils.canonicalStreamId(streamId) !== MANAGED_STORE_ROOT) return false;
    return (await listableManagedIds(context)).length > 0;
  }
  /** Full ids of the managed streams (not the root) this access lists through one of its candidate entries (its own, the policy's). */
  async function listableManagedIds (context: MethodContext): Promise<string[]> {
    const ids: string[] = [];
    for (const entry of context.access.getStoresPermissions(MANAGED_STORE_ID) as Array<{ streamId: string }>) {
      const fullId = storeDataUtils.getFullItemId(MANAGED_STORE_ID, entry.streamId);
      if (fullId === MANAGED_STORE_ROOT || ids.includes(fullId)) continue;
      if (await context.access.canListStream(fullId)) ids.push(fullId);
    }
    return ids;
  }
  /**
   * The managed store's tree (the store root's children as the mall answers
   * them, the streams this access cannot list excluded with their subtrees)
   * cut down to the subtrees this access lists, each once (one inside another
   * listed one is not repeated). A listed stream the tree lacks because its
   * parent cannot be listed (excluded with its subtree) is read on its own,
   * with the same exclusions. A listed stream whose parent this access cannot
   * list gets `parentId: null`, as at the account root.
   */
  async function readableManagedSubtrees (context: MethodContext, tree: StreamLike[], includeTrashed: boolean): Promise<StreamLike[]> {
    const excludedIds = context.access.getCannotListStreamsStreamIds(MANAGED_STORE_ID);
    const found: StreamLike[] = [];
    for (const id of await listableManagedIds(context)) {
      const inTree = treeUtils.findById(tree, id) as StreamLike | null;
      if (inTree != null) {
        found.push(structuredClone(inTree));
        continue;
      }
      const [, inStoreId] = storeDataUtils.parseStoreIdAndStoreItemId(id);
      // Its own trashed state only: a trashed ancestor above the withheld one is not looked at (hiding it then would tell the withheld one's state).
      const [alone] = await mall.streams.get(context.user.id, { id: inStoreId, storeId: MANAGED_STORE_ID, childrenDepth: -1, includeTrashed, excludedIds }) as StreamLike[];
      if (alone == null || (alone.trashed === true && !includeTrashed)) continue;
      if (alone.parentId != null && !(await context.access.canListStream(alone.parentId))) found.push(structuredClone(alone));
    }
    const tops = found.filter((s) => !found.some((other) => other !== s && other.id !== s.id && treeUtils.findById([other], s.id) != null));
    for (const top of tops) {
      if (top.parentId != null && !(await context.access.canListStream(top.parentId))) top.parentId = null;
    }
    return tops;
  }
  // RETRIEVAL
  const sharedSecretsEnsureOnRead = sharedSecrets.createEnsureStreamsOnReadHook({
    mall,
    logger: getLogger('shared-secrets:ensure-on-read')
  });
  api.register('streams.get', commonFns.getParamsValidation(methodsSchema.get.params), sharedSecretsEnsureOnRead, checkAuthorization, applyDefaultsForRetrieval, findAccessibleStreams, includeDeletionsIfRequested, pruneStreamsNotListed);
  /**
   * The table of stream regions (business/src/streams/hiddenRegions.ts)
   * decides what a listing shows, as a last step, every node it withholds
   * removed with its subtree: the streams of hidden regions are listed to no
   * access, whether the owning plugin is active or not; of the named-only
   * regions, an access other than the personal one is shown what it reaches
   * (its own shared-secret substream, with the namespace root that holds it;
   * nothing of the emails container). The excluded ids the mall applies come
   * from stored permissions, which cannot express these rules.
   */
  function pruneStreamsNotListed (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    if (Array.isArray(result?.streams)) result.streams = pruneStreamsNotShown(result.streams, context.access);
    next();
  }
  function applyDefaultsForRetrieval (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    params.parentId ??= null;
    params.includeDeletionsSince ??= null;
    next();
  }
  // The store is always derived from the stream id's prefix (never taken from
  // the client), so the permission check and the read address the same store.
  async function checkAuthorization (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    const streamId = params.parentId || null;
    if (!streamId) { return next(); } // "*" is authorized for everyone
    // A stream of a hidden region is unknown to every access, whether it
    // exists or not (no existence oracle), before any permission check.
    if (isHiddenStreamId(streamId)) {
      return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', storeDataUtils.canonicalStreamId(streamId), null));
    }
    if (await managedParentHidden(context, streamId)) {
      return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', storeDataUtils.canonicalStreamId(streamId), null));
    }
    if (await managedRootPartlyListable(context, streamId)) return next();
    if (!(await context.access.canListStream(streamId))) {
      return next(errors.forbidden('Insufficient permissions or non-existant stream [' + streamId + ']'));
    }
    return next();
  }
  async function findAccessibleStreams (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    const [storeId, streamId] = storeDataUtils.parseStoreIdAndStoreItemId(params.parentId || '*');
    // excludedIds comes from stored permissions, which cannot express the rules
    // of the stream regions: those are applied to the answer as a last step
    // (pruneStreamsNotListed).
    let streams = await mall.streams.get(context.user.id, {
      id: streamId,
      storeId,
      childrenDepth: -1,
      includeTrashed: params.state === 'all',
      excludedIds: context.access.getCannotListStreamsStreamIds(storeId)
    });
    if (storeId === MANAGED_STORE_ID && streamId === '*' && !context.access.isPlatformAccess()) {
      // The managed store root, for an access that is no platform access: the
      // root's children when it can list the root (its withheld streams are
      // already excluded), else only the subtrees it can list. Answered here,
      // never through the single-stream unwrap below; no store root in the
      // mall's answer: nothing listed.
      const root = streams.find((s: StreamLike) => s.id === MANAGED_STORE_ROOT);
      const children = root?.children ?? [];
      result.streams = root == null
        ? []
        : (await context.access.canListStream(MANAGED_STORE_ROOT)) ? children : await readableManagedSubtrees(context, children, params.state === 'all');
      return next();
    }
    if (streamId !== '*') {
      const fullStreamId = storeDataUtils.getFullItemId(storeId, streamId);
      const inResult = treeUtils.findById(streams, fullStreamId);
      if (!inResult) {
        return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', fullStreamId, null));
      }
    } else if (await context.access.canListStream('*')) {
      // The managed store is never listed implicitly (a personal token, a `*`
      // grant): it is reached by naming `:_managed:` as parentId.
      streams = streams.filter((s: StreamLike) => s.id !== MANAGED_STORE_ROOT);
    } else {
      // request is "*" and not personal access
      // cherry pick accessible streams from result
      /********************************
       * This is not optimal (fetches all streams) and not accurate
       * This method can "duplicate" streams, if read rights have been given to a parent and one of it's children
       * Either:
       *  - detect parent / child relationships
       *  - pass a list of streamIds to store.streams.get() to get a consolidated answer
       *********************************/
      const listables = context.access.getListableStreamIds();
      // An access limited by its managing access: each candidate (its own
      // entries, then the managing access's) is judged, and one inside a
      // subtree already listed is not listed twice.
      const clipped = context.access.isClipped();
      const filteredStreams: StreamLike[] = [];
      for (const listable of listables) {
        const listableFullStreamId = storeDataUtils.getFullItemId(listable.storeId, listable.streamId);
        // An own grant on the managed store is capped by the user policy.
        if ((clipped || listable.storeId === MANAGED_STORE_ID) && !(await context.access.canListStream(listableFullStreamId))) continue;
        if (clipped && treeUtils.findById(filteredStreams, listableFullStreamId) != null) continue;
        const inResult = treeUtils.findById(streams, listableFullStreamId);
        if (inResult) {
          const copy = structuredClone(inResult);
          filteredStreams.push(copy);
        } else {
          if (storeId === 'local' && listable.storeId !== 'local') {
            // fetch stream structures for listables not in local and add it to the result
            const listableStreamAndChilds = await mall.streams.get(context.user.id, {
              id: listable.streamId,
              storeId: listable.storeId,
              childrenDepth: -1,
              includeTrashed: params.state === 'all',
              excludedIds: context.access.getCannotListStreamsStreamIds(listable.storeId)
            });
            filteredStreams.push(...listableStreamAndChilds);
          }
        }
      }
      // A subtree listed before one that holds it (a managing access's entry
      // above this access's own): only the outer one stays.
      streams = clipped
        ? filteredStreams.filter((s) => !filteredStreams.some((other) => other !== s && other.id !== s.id && treeUtils.findById([other], s.id) != null))
        : filteredStreams;
    }
    // remove non visible parentIds from
    for (const rootStream of streams) {
      if (rootStream.parentId != null &&
                !(await context.access.canListStream(rootStream.parentId))) {
        rootStream.parentId = null;
      }
    }
    // if request was made on parentId .. return only the children
    if (params.parentId && streams.length === 1) {
      streams = streams[0].children;
    }
    result.streams = streams;
    next();
  }
  async function includeDeletionsIfRequested (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    if (params.includeDeletionsSince == null) {
      return next();
    }
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(params.parentId || '*');
    // Stream deletion records keep no parent: only an access reading the
    // whole store may see them (an empty list otherwise), and the table of
    // stream regions decides as for the listing: the records of hidden
    // regions are listed to no access, those of the named-only regions as
    // their streams would be (only the personal access sees the records of
    // emails streams and of other accesses' shared-secret substreams).
    if (!(await context.access.canReadWholeStore(storeId))) {
      result.streamDeletions = [];
      return next();
    }
    try {
      const deletedStreams = await mall.streams.getDeletions(context.user.id, params.includeDeletionsSince, [storeId]);
      result.streamDeletions = deletedStreams.filter((s: { id: string }) => isShownInListing(context.access, s.id));
    } catch (err) {
      return next(errors.unexpectedError(err));
    }
    return next();
  }
  // CREATION
  const cmcStreamCreateHook = cmc.createStreamCreateReservedRootHook({ errors });
  // Account-delegation reserved-namespace guards. Gated on `delegation:active`
  // (default true); passthrough when inactive so the chains stay identical.
  const delegationActive = config.get('delegation:active') !== false;
  const delegationPassthrough = (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) => next();
  const delegationStreamCreateHook = delegationActive
    ? delegation.createStreamCreateReservedRootHook({ errors })
    : delegationPassthrough;
  const delegationStreamDeleteHook = delegationActive
    ? delegation.createStreamDeleteReservedRootHook({ errors })
    : delegationPassthrough;
  // A move (`update.parentId`) cannot enter a plugin-managed region nor take
  // a plugin-managed stream out of its place, for every token type: the
  // plugins read their regions by stream query, so a user subtree moved there
  // would be read as their records. Wired before the permission walk
  // (applyPrerequisitesForUpdate), like the create guards.
  const cmcStreamUpdateHook = cmc.createStreamUpdateReservedRootHook({ errors, mall: await buildMallForCmc() });
  const delegationStreamUpdateHook = delegationActive
    ? delegation.createStreamUpdateReservedRootHook({ errors })
    : delegationPassthrough;
  const sharedSecretsStreamUpdateGuard = sharedSecrets.createStreamUpdateGuard({ errors });
  const sharedSecretsStreamCreateGuard = sharedSecrets.createStreamCreateGuard({ errors });
  const emailsStreamCreateGuard = emailsGuards.createStreamCreateGuard({ errors });
  const emailsStreamUpdateGuard = emailsGuards.createStreamUpdateGuard({ errors });
  const emailsStreamDeleteGuard = emailsGuards.createStreamDeleteGuard({ errors });
  const cmcEnsureReservedParentsHook = cmc.createEnsureReservedParentsHook({
    mall,
    logger: getLogger('cmc:ensure-reserved-parents'),
  });
  // A stream id may be written store-prefixed (`:local:<id>`), which the mall
  // resolves to the same local stream as `<id>`. Canonicalise `id` / `parentId`
  // / `update.parentId` once, before the plugin and permission chains, so a
  // prefixed alias cannot slip a reserved id past a raw-string guard.
  function canonicalizeLocalStreamIds (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    if (params != null && typeof params === 'object') {
      if (typeof params.id === 'string') params.id = storeDataUtils.canonicalStreamId(params.id);
      // A parent spelled as the local store root (`:local:`) is the root.
      if (typeof params.parentId === 'string') {
        const parent = storeDataUtils.canonicalStreamId(params.parentId);
        params.parentId = parent === '*' ? null : parent;
      }
      const update = params.update as { parentId?: unknown } | undefined;
      if (update != null && typeof update === 'object' && typeof update.parentId === 'string') {
        const parent = storeDataUtils.canonicalStreamId(update.parentId);
        update.parentId = parent === '*' ? null : parent;
      }
    }
    next();
  }
  /**
   * streams.create / streams.update / streams.delete: no API write reaches a
   * stream of a hidden region (business/src/streams/hiddenRegions.ts), for any
   * access, whether the owning plugin is active or not; the plugins write
   * their regions through the data-access layer. Wired after the plugins'
   * own guards (which refuse first where they apply, with their ids, decided
   * on the id alone), and answered as for a missing stream, whether the
   * hidden stream exists or not:
   * - a hidden `id` to update or delete: `unknown-resource`;
   * - a hidden `parentId` (create) or `update.parentId` (move):
   *   `unknown-referenced-resource`, the missing-parent answer;
   * - a hidden `id` to create (under a visible parent): `invalid-item-id`.
   * A stream holding a region (an ancestor of a region's root) is neither
   * moved, trashed nor deleted (403): the region would move or go with it.
   */
  function refuseHiddenStreamWrites (method: 'create' | 'update' | 'delete') {
    return async function hiddenStreamWriteGuard (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
      const id = params?.id;
      if (method === 'create') {
        if (isHiddenStreamId(params.parentId)) {
          return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', params.parentId, null));
        }
        if (isHiddenStreamId(id)) {
          return next(errors.invalidItemId('The specified id "' + id + '" is not allowed.'));
        }
        return next();
      }
      if (isHiddenStreamId(id)) return next(errors.unknownResource('stream', id));
      const newParentId = method === 'update' ? params.update?.parentId : undefined;
      if (method === 'update' && isHiddenStreamId(newParentId)) {
        return next(errors.unknownReferencedResource('parent stream', 'parentId', newParentId));
      }
      const trashes = method === 'update' && params.update?.trashed === true;
      if ((method === 'delete' || newParentId !== undefined || trashes) && await holdsHiddenRegion(context, id)) {
        return next(errors.forbidden('Stream "' + id + '" holds streams managed by the platform: it cannot be moved, trashed or deleted.'));
      }
      next();
    };
  }
  /** Whether the stream `id` (of the local store) has a hidden region below it. */
  async function holdsHiddenRegion (context: MethodContext, id: unknown): Promise<boolean> {
    if (typeof id !== 'string') return false;
    const [storeId, inStoreId] = storeDataUtils.parseStoreIdAndStoreItemId(id);
    if (storeId !== storeDataUtils.LocalStoreId) return false;
    const subtree = await mall.streams.get(context.user.id, { id: inStoreId, storeId, includeTrashed: true, childrenDepth: -1 }) as StreamLike[];
    if (subtree.length === 0) return false;
    const ids: string[] = treeUtils.collectPluckFromRootItem(subtree[0], 'id');
    return ids.some((streamId) => isHiddenStreamId(streamId));
  }
  // Size limit of `clientData` (limits.fields), on what the call sends; on an
  // update, on the merged map and against what is stored (below).
  function clientDataRefusal (result: unknown, stored?: unknown) {
    return fieldRefusal(readAccountLimits((key: string) => config.get(key)), 'clientData', result, stored);
  }
  function checkStreamSizesForCreate (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    next(clientDataRefusal(params.clientData));
  }
  api.register(
    'streams.create',
    commonFns.getParamsValidation(methodsSchema.create.params),
    checkStreamSizesForCreate,
    canonicalizeLocalStreamIds,
    cmcEnsureReservedParentsHook,
    cmcStreamCreateHook,
    delegationStreamCreateHook,
    refuseHiddenStreamWrites('create'),
    sharedSecretsStreamCreateGuard,
    emailsStreamCreateGuard,
    applyDefaultsForCreation,
    applyPrerequisitesForCreation,
    createStream);

  function applyDefaultsForCreation (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    params.parentId ??= null;
    next();
  }
  async function applyPrerequisitesForCreation (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    // A managed stream created at the top judges the managed store root (the
    // account root is not where it goes).
    const parentForCheck = params.parentId ?? (isManagedStream(params.id) ? MANAGED_STORE_ROOT : null);
    if (await managedParentHidden(context, params.parentId)) {
      return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', params.parentId, null));
    }
    if (!(await context.access.canCreateChildOnStream(parentForCheck))) {
      return process.nextTick(next.bind(null, errors.forbidden()));
    }
    // check if parentId is valid
    if (params.parentId != null) {
      const readParent = () => mall.streams.get(context.user.id, {
        id: params.parentId,
        includeTrashed: true,
        childrenDepth: 1
      });
      let parentResults = await readParent();
      // A reserved CMC parent (e.g. `:_cmc:apps`) removed after the plugin's
      // per-process memo said the tree exists: recreate the tree once, read again
      // (never for an account that is gone or being erased).
      if (parentResults.length === 0 && cmc.isReservedTreeStreamId(params.parentId)) {
        try {
          await cmc.recreateReservedParents(cmcReservedRecoveryDeps(mall, logger), context.user.id);
          parentResults = await readParent();
        } catch (err) {
          logger.warn('cmc reserved parents not recreated: ' + (err as Error).message);
        }
      }
      if (parentResults.length === 0) {
        return next(errors.unknownReferencedResource('unknown Stream:', 'parentId', params.parentId, null));
      }
      if (parentResults[0].trashed != null) {
        // trashed parent
        return next(errors.invalidOperation('parent stream is trashed', 'parentId', params.parentId));
      }
    }
    {
      const ref = params.parentId ?? params.id ?? null;
      const [storeId] = ref == null ? [storeDataUtils.LocalStoreId] : storeDataUtils.parseStoreIdAndStoreItemId(ref);
      const parentStreamId = params.parentId == null ? null : storeDataUtils.parseStoreIdAndStoreItemId(params.parentId)[1];
      const limitError = await streamTreeLimitError(context.user.id!, storeId, parentStreamId, 1, 1);
      if (limitError != null) return next(limitError);
    }
    // strip ignored properties
    if (Object.hasOwnProperty.call(params, 'children')) {
      delete params.children;
    }

    if (params.id) {
      const [storeId, streamId] = storeDataUtils.parseStoreIdAndStoreItemId(params.id);
      // Skip slugify for path-style namespaces where colons inside the id
      // are load-bearing (e.g. :_cmc:apps:stormm:study-A). The slug package
      // strips all colons, which would munge the user-facing path. Today only
      // CMC needs this; if more plugins adopt :path:style: IDs, generalize
      // via a registry instead of more special-cases.
      // An id already made of valid characters is kept as given: slugify
      // would otherwise rewrite it (e.g. collapse `a--b` into `a-b`) and a
      // client computing the id could no longer find its stream.
      // The managed store holds no namespace: an in-store id starting with a
      // colon (`:_managed::_cmc:x`) is refused, not kept as a path.
      if (storeId === MANAGED_STORE_ID && streamId.startsWith(':')) {
        return process.nextTick(next.bind(null, errors.invalidItemId('The specified id "' + params.id + '" is not allowed.')));
      }
      const isPathStyleId = streamId.startsWith(':_cmc:');
      const keepAsGiven = isPathStyleId || commonFns.isValidStreamIdForCreation(streamId);
      const slugId = keepAsGiven ? streamId : slugify(streamId);
      // Whitespace or a control character is refused in the final id on every
      // branch (a path-style id is kept as given): the SQLite engine stores an
      // event's stream ids separated by spaces, so such an id would file its
      // events under other streams too.
      if (string.isReservedId(streamId) || string.isReservedId(slugId) ||
          string.isBuiltInPropertyName(streamId) || string.isBuiltInPropertyName(slugId) ||
          /[\s\u0000-\u001f\u007f]/.test(slugId)) { // eslint-disable-line no-control-regex
        return process.nextTick(next.bind(null, errors.invalidItemId('The specified id "' + params.id + '" is not allowed.')));
      }
      params.id = storeDataUtils.getFullItemId(storeId, slugId);
    }
    context.initTrackingProperties(params);
    next();
  }
  async function createStream (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    try {
      const newStream = await mall.streams.create(context.user.id, params);
      result.stream = newStream;
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_STREAMS_CHANGED);
      notifyScopedStreamChange(context.user.username, newStream, 'create');
      await rescopeWebhooks(context);
      next();
    } catch (err) {
      // Already an API error
      if (err instanceof APIError) {
        return next(err);
      }
      return next(errors.unexpectedError(err));
    }
  }
  // UPDATE
  api.register('streams.update', commonFns.getParamsValidation(methodsSchema.update.params), canonicalizeLocalStreamIds, cmcStreamUpdateHook, delegationStreamUpdateHook, refuseHiddenStreamWrites('update'), sharedSecretsStreamUpdateGuard, emailsStreamUpdateGuard, commonFns.catchForbiddenUpdate(streamSchema('update'), () => getUpdates().ignoreProtectedFields, logger), applyPrerequisitesForUpdate, updateStream);
  async function applyPrerequisitesForUpdate (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    if (params?.update?.parentId === params.id) {
      return next(errors.invalidOperation('The provided "parentId" is the same as the stream\'s "id".', params.update));
    }
    // A managed stream (or target parent) withheld from this access is
    // answered as an absent one, whether it exists or not (no existence oracle).
    if (await context.access.isManagedStreamWithheld(params.id!)) {
      return process.nextTick(next.bind(null, errors.unknownResource('stream', params.id)));
    }
    if (await managedParentHidden(context, params.update?.parentId)) {
      return next(errors.unknownReferencedResource('parent stream', 'parentId', params.update!.parentId));
    }
    // check stream
    const stream = await context.streamForStreamId(params.id!, null);
    if (!stream) {
      return process.nextTick(next.bind(null, errors.unknownResource('stream', params.id)));
    }
    // Judged on the requested (canonical) id: a store answers its in-store id,
    // which for another store than the local one would name a local stream.
    if (!(await context.access.canUpdateStream(params.id!))) {
      // A stream id a caller can compute (a CMC channel, named after a
      // counterparty) that this access cannot list is answered as an absent
      // one: a refusal would tell that it exists.
      if (isComputableStreamId(params.id) && !(await context.access.canListStream(params.id!))) {
        return next(errors.unknownResource('stream', params.id));
      }
      return process.nextTick(next.bind(null, errors.forbidden()));
    }
    if (params.update!.clientData !== undefined) {
      const refusal = clientDataRefusal(mergedMap(stream.clientData, params.update!.clientData), stream.clientData);
      if (refusal != null) return next(refusal);
    }
    // A move needs `manage` on the target parent (the root when null); a
    // rename, or an update repeating the current parentId, does not.
    const parentChanges = params.update!.parentId !== undefined &&
      (params.update!.parentId ?? null) !== (stream.parentId ?? null);
    // Read by updateStream: a move ends the account's exchanged sessions.
    (context as { streamMoved?: boolean }).streamMoved = parentChanges;
    // Plugin-managed regions: a stream cannot be moved INTO a reserved region,
    // and a plugin-managed stream cannot be moved out of its place, for every
    // token (a personal token manages every stream, so the permission walk
    // below would not stop it). Checked here, where `parentChanges` is known,
    // so a rename that repeats the current parentId is not treated as a move.
    if (parentChanges) {
      const movedId = params.id!;
      const newParentId = params.update!.parentId;
      if (cmc.isReservedParentId(newParentId) || cmc.isPluginManagedStreamId(movedId)) {
        return next(errors.invalidOperation(
          'Stream "' + movedId + '" cannot be moved into or out of a plugin-managed region of :_cmc:.',
          { id: 'cmc-reserved-stream', streamId: movedId, parentId: newParentId ?? null }));
      }
      if (delegationActive &&
          ((typeof newParentId === 'string' && delegation.isDelegationStreamId(newParentId)) ||
           delegation.isDelegationStreamId(movedId))) {
        return next(errors.invalidOperation(
          'Stream "' + movedId + '" cannot be moved into or out of the account-delegation namespace.',
          { id: 'delegation-reserved-stream', streamId: movedId, parentId: newParentId ?? null }));
      }
    }
    // A managed stream moved to the top lands at the managed store root.
    const newParentForCheck = params.update!.parentId ?? (isManagedStream(params.id) ? MANAGED_STORE_ROOT : null);
    if (parentChanges && !(await context.access.canCreateChildOnStream(newParentForCheck))) {
      return process.nextTick(next.bind(null, errors.forbidden()));
    }
    if (parentChanges) {
      // A move relocates the whole subtree in every access's permission walk,
      // so a non-personal access must manage every stream in it (a descendant
      // granted at a lower level would otherwise travel along, as for a
      // deletion); and the new parent cannot be inside the subtree (a cycle).
      const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(params.id);
      const subtree = await mall.streams.get(context.user.id, { id: storeStreamId, includeTrashed: true, childrenDepth: -1, storeId });
      if (subtree.length === 0) {
        return next(errors.unknownResource('stream', params.id));
      }
      const streamAndDescendantIds: string[] = treeUtils.collectPluckFromRootItem(subtree[0], 'id');
      if (params.update!.parentId != null && streamAndDescendantIds.includes(params.update!.parentId)) {
        return next(errors.invalidOperation('The provided "parentId" is the stream itself or one of its descendants.', { id: params.id, parentId: params.update!.parentId }));
      }
      const newParentStreamId = params.update!.parentId == null ? null : storeDataUtils.parseStoreIdAndStoreItemId(params.update!.parentId)[1];
      const limitError = await streamTreeLimitError(context.user.id!, storeId, newParentStreamId, measureTree(subtree, null).height, 0);
      if (limitError != null) return next(limitError);
      // (the personal access manages every stream, but in the managed store)
      if (!context.access.isPersonal() || isManagedStream(params.id)) {
        for (const descendantId of streamAndDescendantIds) {
          if (!(await context.access.canUpdateStream(descendantId))) {
            return next(errors.forbidden());
          }
        }
      }
    }
    // check target parent if needed
    if (params.update!.parentId && params.update!.parentId !== stream.parentId) {
      const targetParentArray = await mall.streams.get(context.user.id, {
        id: params.update!.parentId,
        includeTrashed: true,
        childrenDepth: 1
      });
      if (targetParentArray.length === 0) {
        // no parent
        return next(errors.unknownReferencedResource('parent stream', 'parentId', params.update!.parentId));
      }
      const targetParent = targetParentArray[0];
      if (targetParent.trashed != null) {
        // trashed parent
        return next(errors.invalidOperation('parent stream is trashed', 'parentId', params.update!.parentId));
      }
      if (targetParent.children != null) {
        for (const child of targetParent.children) {
          if (child.name === params.update!.name) {
            return next(errors.itemAlreadyExists('sibling stream', {
              name: params.update!.name
            }));
          }
        }
      }
    }
    context.updateTrackingProperties(params.update!);
    next();
  }
  /**
   * A stream was moved: every session obtained by exchanging a shared access
   * of the account ends (and the resource servers' copies of them). Such a
   * session may name a stream below its access's own, and a move changes
   * what the access reaches without changing the access. The move is done
   * either way: a session not deleted is logged with its id.
   */
  async function endExchangedSessions (context: MethodContext, cause: 'stream-moved' | 'stream-deleted' = 'stream-moved'): Promise<void> {
    const what = cause === 'stream-moved' ? 'streams.update: a stream was moved' : 'streams.delete: a stream was deleted for good';
    try {
      const { failed } = await deleteAccessExchangeSessionsOfAccount({ id: context.user.id as string, username: String(context.user.username) }, cause);
      if (failed.length > 0) {
        getLogger('streams').error(what + ', but sessions obtained by exchanging a shared access were not ended: ' + failed.join(', '));
      }
    } catch (err) {
      getLogger('streams').error(what + ', but the sessions obtained by exchanging a shared access could not be listed: ' + String((err as Error)?.message || err));
    }
  }

  async function updateStream (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    try {
      const updateData: Partial<StreamLike> = structuredClone(params.update!);
      updateData.id = params.id;
      const updatedStream = await mall.streams.update(context.user.id, updateData);
      result.stream = updatedStream;
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_STREAMS_CHANGED);
      notifyScopedStreamChange(context.user.username, updatedStream, 'update');
      await rescopeWebhooks(context);
      if ((context as { streamMoved?: boolean }).streamMoved === true) await endExchangedSessions(context);
      return next();
    } catch (err) {
      if (err instanceof APIError) {
        return next(err);
      }
      return next(errors.unexpectedError(err));
    }
  }
  // DELETION
  // Reserved-root immutability. The base permission model
  // (AccessLogic._canManageStream) returns true for personal accesses,
  // so without this guard a personal token could delete `:_cmc:` and
  // silently break every active CMC relationship on the account. Wired
  // BEFORE the existing permission check so the rejection is plugin-
  // owned (not permission-shaped) and surfaces a stable error id.
  // The mall lets it tell the chat stream of an ended relationship, which the
  // account owner may delete, from one still in use.
  const cmcStreamDeleteHook = cmc.createStreamDeleteReservedRootHook({ errors, mall: await buildMallForCmc() });
  // Group accounts: a team stream deleted for good narrows every membership
  // covering it (the member accesses minted under it are deleted on the
  // patient cores, recorded on the parent stream). Called by deleteWithData
  // once every check passed, never for a refused delete nor for trashing.
  const cmcNarrowOnStreamDeleted = cmc.createStreamDeleteNarrowing({
    // Runs after the response, like the other post-response CMC work.
    mall: await buildBackgroundMallForCmc(),
    memberSweep: await buildMemberSweep(api),
    logger: getLogger('cmc:stream-delete-narrowing'),
  });
  const sharedSecretsStreamDeleteGuard = sharedSecrets.createStreamDeleteGuard({ errors });
  api.register('streams.delete', commonFns.getParamsValidation(methodsSchema.del.params), canonicalizeLocalStreamIds, cmcStreamDeleteHook, delegationStreamDeleteHook, refuseHiddenStreamWrites('delete'), sharedSecretsStreamDeleteGuard, emailsStreamDeleteGuard, verifyStreamExistenceAndPermissions, deleteStream);
  async function verifyStreamExistenceAndPermissions (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    params.mergeEventsWithParent ??= null;
    // A withheld managed stream is answered as an absent one (no existence oracle).
    if (await context.access.isManagedStreamWithheld(params.id!)) {
      return process.nextTick(next.bind(null, errors.unknownResource('stream', params.id)));
    }
    context.stream = await context.streamForStreamId(params.id!, null);
    if (context.stream == null) {
      return process.nextTick(next.bind(null, errors.unknownResource('stream', params.id)));
    }
    // The requested (canonical) id, not the store's in-store id (see update).
    if (!(await context.access.canDeleteStream(params.id!))) {
      return process.nextTick(next.bind(null, errors.forbidden()));
    }
    next();
  }
  function deleteStream (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    // Invariant: the preceding canDeleteStream step verified context.stream.
    if (context.stream!.trashed == null) {
      // move to trash
      flagAsTrashed(context, params, result, next);
    } else {
      // actually delete
      deleteWithData(context, params, result, next);
    }
  }
  async function flagAsTrashed (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    const updatedData: Partial<StreamLike> = { trashed: true };
    context.updateTrackingProperties(updatedData);
    updatedData.id = params.id;
    try {
      const updatedStream = await mall.streams.update(context.user.id, updatedData);
      result.stream = updatedStream;
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_STREAMS_CHANGED);
      notifyScopedStreamChange(context.user.username, updatedStream, 'trash');
      await rescopeWebhooks(context);
      return next();
    } catch (err) {
      if (err instanceof APIError) {
        return next(err);
      }
      return next(errors.unexpectedError(err));
    }
  }
  function attachmentsSize (attachments: Array<{ size?: number }> | null | undefined): number {
    return (attachments ?? []).reduce((total: number, att) => total + (att?.size ?? 0), 0);
  }
  // The account's `storageUsed.attachedFiles`, approximately, as events.delete
  // keeps it between two passes of the storage-size job (written, and told to
  // its scoped listeners, only when it changes). Logged, never raised.
  async function deductAttachedFiles (context: MethodContext, bytes: number): Promise<void> {
    try {
      const usersRepository = await getUsersRepository();
      await usersRepository.adjustAttachedFiles(context.user.id, -bytes);
    } catch (err) {
      logger.warn('stream deletion: storageUsed not updated: ' + (err as Error).message);
    }
  }
  async function deleteWithData (context: MethodContext, params: StreamsParams, result: StreamsResult, next: MethodNext) {
    const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(params.id);
    // Load stream and chlidren (context.stream does not have expanded children tree)
    const streamToDeleteSingleArray = await mall.streams.get(context.user.id, {
      id: storeStreamId,
      includeTrashed: true,
      childrenDepth: -1,
      storeId
    });

    const streamToDelete = streamToDeleteSingleArray[0]; // no need to check existence: done before in verifyStreamExistenceAndPermissions
    const streamAndDescendantIds = treeUtils.collectPluckFromRootItem(streamToDelete, 'id');
    // keep stream and children to delete in next step
    context.streamToDeleteAndDescendantIds = streamAndDescendantIds;
    const parentId = streamToDelete.parentId;
    const cleanDescendantIds = streamAndDescendantIds.map((s: string) => storeDataUtils.parseStoreIdAndStoreItemId(s)[1]);
    // The actual deletion removes the whole subtree (and its events), so a
    // non-personal access must be able to manage every stream in it, not only
    // the target: a child granted at a lower level would otherwise be deleted
    // through its parent.
    // (the personal access manages every stream, but in the managed store)
    if (!context.access.isPersonal() || isManagedStream(params.id)) {
      for (const descendantId of streamAndDescendantIds) {
        if (!(await context.access.canDeleteStream(descendantId))) {
          return next(errors.forbidden());
        }
      }
    }
    // check if root stream and linked events exist
    if (params.mergeEventsWithParent === true && parentId == null) {
      return next(errors.invalidOperation('Deleting a root stream with mergeEventsWithParent=true is rejected ' +
                'since there is no parent stream to merge linked events in.', { streamId: params.id }));
    }
    // Merging moves the subtree's events into the parent stream, which amounts
    // to creating events there.
    if (params.mergeEventsWithParent === true && parentId != null && !(await context.access.canCreateEventsOnStream(parentId))) {
      return next(errors.forbidden());
    }
    const events = await mall.events.getWithParamsByStore(context.user.id, {
      [storeId]: { streams: [{ any: cleanDescendantIds }], limit: 1 }
    });

    const hasLinkedEvents = !!events.length;
    if (hasLinkedEvents) {
      // has linked events -----------------
      if (params.mergeEventsWithParent === null) {
        return next(errors.invalidParametersFormat('There are events referring to the deleted items ' +
                    'and the `mergeEventsWithParent` parameter is missing.'));
      }
    }

    // --- all tests are passed
    // A group's team stream going for good: the memberships covering it are
    // narrowed (fire and forget; the deletion below proceeds regardless).
    cmcNarrowOnStreamDeleted(context.user.id, { id: params.id, parentId });
    // --- create result streams and start send result as they come
    const updatedEventsStream = new ItemsStream();
    result.addStream!('updatedEvents', updatedEventsStream);
    const singleItemDeletedStream = new ItemsStream();
    result.addStream!('streamDeletion', singleItemDeletedStream, false);
    next(); // <== call next here to avoid await blocking

    if (hasLinkedEvents) {
      // Scoped listeners are told of each event (up to a cap, then once in
      // bulk), before the streams go: a scope naming one is dropped then.
      const notifier = createStreamDeleteNotifier(context.user.username, streamAndDescendantIds, logger);
      if (params.mergeEventsWithParent) {
        // -- Case 1 -- Merge events with parent
        // add parent stream Id if needed and remove deleted stream ids
        // the following add "parentId" if not present and remove "streamAndDescendantIds"
        // A moved event is modified by the access deleting the stream: stamped
        // like an events.update, so a `modifiedSince` sync sees the move.
        const query = { streams: [{ any: streamAndDescendantIds }] };
        await mall.events.updateMany(context.user.id, query, {
          addStreams: [parentId],
          removeStreams: streamAndDescendantIds,
          fieldsToSet: context.updateTrackingProperties({})
        }, function (event: { streamIds?: string[]; [k: string]: unknown }) {
          if (event == null) return;
          updatedEventsStream.add({ action: 'mergedToParent', id: event.id });
          notifier.event(event as NotifiedEvent, 'change');
        });
      } else {
        // case  mergeEventsWithParent = false
        let deletedAttachmentBytes = 0;
        const eventsStream = await mall.events.getStreamedWithParamsByStore(context.user.id, { [storeId]: { streams: [{ any: cleanDescendantIds }] } });
        for await (const event of eventsStream) {
          const remaningStreamsIds = event.streamIds!.filter((id: string) => !streamAndDescendantIds.includes(id));
          if (remaningStreamsIds.length === 0) { // no more streams deleted event
            await mall.events.delete(context.user.id, event);
            updatedEventsStream.add({ action: 'deleted', id: event.id });
            notifier.event(event, 'delete');
            deletedAttachmentBytes += attachmentsSize(event.attachments);
          } else { // update event without these streams
            event.streamIds = remaningStreamsIds;
            context.updateTrackingProperties(event);
            const updated = await mall.events.update(context.user.id, event);
            updatedEventsStream.add({ action: 'updatedStreamIds', id: event.id });
            notifier.event(updated ?? event, 'change');
          }
        }
        await deductAttachedFiles(context, deletedAttachmentBytes);
      }
      notifier.finish();
      pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_EVENTS_CHANGED);
    }
    updatedEventsStream.add(null); // close stream
    // finally delete stream
    // Invariant: set above in this function, from the subtree read.
    for (const streamIdToDelete of context.streamToDeleteAndDescendantIds!) {
      try {
        await mall.streams.delete(context.user.id, streamIdToDelete);
      } catch (err) {
        logger.error('Failed deleted some streams', err);
      }
    }
    // The ids are free: one created again under another parent would be read
    // by a session cut on the tree before (as for a move). Done before the
    // answer ends.
    await endExchangedSessions(context, 'stream-deleted');
    singleItemDeletedStream.push({ id: params.id });
    singleItemDeletedStream.push(null); // close stream
    pubsub.notifications.emit(context.user.username, pubsub.USERNAME_BASED_STREAMS_CHANGED);
    notifyScopedStreamChange(context.user.username, { id: params.id }, 'delete');
    rescopeWebhooks(context);
  }
}

class ItemsStream extends Readable {
  buffer: unknown[];
  constructor () {
    super({ objectMode: true });
    this.buffer = [];
  }

  add (item: unknown) { this.push(item); }

  _read () {
    let push = true;
    while (this.buffer.length > 0 && push) {
      push = this.push(this.buffer.shift());
    }
  }
}
