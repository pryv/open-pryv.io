/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import * as cmc from 'cmc';
import cache from 'cache';
import { ApiEndpoint, fromCallback } from 'utils';
import { getMall } from 'mall';
import { getStorageLayer } from 'storage';
import { getUsersRepository } from 'business/src/users/index.ts';
import { getErasuresLocal } from 'business/src/auth/erasures.ts';
import { getLogger } from '@pryv/boiler';
import { pubsub, ACCESS_UPDATED, USERNAME_BASED_ACCESSES_CHANGED } from 'messages';
import { webhooks } from 'business';
import { composeWireAccess } from 'business/src/accesses/refs.ts';
import { reindexAccessNonFatal } from 'platform/src/accessIndex.ts';
import { deleteAccessChainRecorded, recordAccessWrite } from './accessWriteAudit.ts';
import { notifyScopedAccessChange } from './accessDeletion.ts';
import { rescopeWebhooksOfAccess } from './webhookScopes.ts';
import { reconcileSessionsOfGrant } from './oauthSessionReconcile.ts';
import { samePermissionKeys } from '../../routes/oauth2/types.ts';

import type { MallLike } from 'cmc/src/_types.ts';
import type { ReservedParentsDeps } from 'cmc/src/reservedParents.ts';

/**
 * A mall-with-accesses for the CMC modules' deps.
 *
 * The Mall exposes `streams` + `events` but NOT `accesses` (accesses live in a
 * separate storage), while the CMC handlers were written against a
 * `mall.accesses.{create,get,update,delete}` shape. The adapter bridges the two
 * AND invalidates the token-auth access-logic cache after every
 * accesses.update/delete (which is precisely why the CMC handlers never bust
 * caches themselves).
 *
 * Every CMC wiring site MUST use this composed mall, not the raw Mall: passing
 * the raw Mall gives the handlers a `mall` with no `accesses`, so anything that
 * reaches for `mall.accesses` (e.g. the responses-stream hook refusing a
 * same-subject re-accept of an open-link invite) silently becomes a no-op.
 *
 * The underlying mall / storage-layer / users-repository / cache are all
 * process-global singletons, so the composed mall is built once and shared
 * across the method modules that need it.
 */
let cached: MallLike | null = null;

type NodeCallback = (err: Error | null, result?: unknown) => void;
type PluginAccess = { id: string; serial?: number | null; type?: string; token?: string; permissions?: Permissions | null; expires?: number | null; clientData?: { delegation?: unknown } | null };
type Permissions = Parameters<typeof samePermissionKeys>[0];

/** What a record of a changed access is about. */
const RECORDED_FIELDS = ['permissions', 'expires'] as const;

function sameValue (field: typeof RECORDED_FIELDS[number], before: unknown, after: unknown): boolean {
  if (field === 'expires') return (before ?? null) === (after ?? null);
  return samePermissionKeys((before ?? []) as Permissions, (after ?? []) as Permissions);
}

/** The plugin an access belongs to: the delegation plugin stamps its own. */
function pluginOf (access: PluginAccess | null | undefined): 'cmc' | 'delegation' {
  return access?.clientData?.delegation != null ? 'delegation' : 'cmc';
}

/**
 * Drop an access written by the CMC / delegation adapter from the access
 * cache of this worker and of its siblings. The cross-worker unset message is
 * keyed by token: when neither this worker's cache nor the storage read
 * around the write gave the token, the user's whole access cache is dropped
 * (that bust is keyed by user id), so no sibling keeps the old access.
 */
function invalidateCmcAccessCache (userId: string, accessId: string, accessToken?: string): void {
  const cachedLogic = cache.getAccessLogicForId(userId, accessId);
  if (cachedLogic != null) {
    cache.unsetAccessLogic(userId, cachedLogic);
    return;
  }
  if (accessToken != null) {
    cache.unsetAccessLogic(userId, { id: accessId, token: accessToken });
    return;
  }
  cache.unsetUserData(userId);
}

async function buildMallForCmc (): Promise<MallLike> {
  if (cached != null) return cached;
  const mall = await getMall();
  const storageLayer = await getStorageLayer();
  const usersRepository = await getUsersRepository();

  const webhooksRepository = new webhooks.Repository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);

  const cmcMallAccessesAdapter = cmc.createMallAccessesAdapter({
    storageAccesses: storageLayer.accesses,
    apiEndpointBuild: ApiEndpoint.build.bind(ApiEndpoint),
    resolveUsername: async (userId: string) => {
      const u = await usersRepository.getUserById(userId);
      return u?.username;
    },
    invalidateAccessCache: invalidateCmcAccessCache,
    logger: getLogger('cmc:mall-accesses-adapter'),
    // Every plugin delete is the route's deletion (soft delete with its
    // record, webhook cascade, alias release, breach-scope tombstone,
    // cache bust on every worker, final pass), never a bare row removal.
    deleteAccess: async (userId: string, accessId: string) => {
      const u = await usersRepository.getUserById(userId);
      if (u?.username == null) throw new Error('cmc-mall-accesses-adapter: cannot resolve username for userId=' + userId);
      const row = await fromCallback((cb: NodeCallback) =>
        storageLayer.accesses.findOne({ id: userId, username: u.username }, { id: accessId }, null, cb)) as PluginAccess | null;
      const outcome = await deleteAccessChainRecorded({ id: userId, username: u.username }, { id: accessId },
        { source: pluginOf(row), cause: 'plugin' });
      return { id: accessId, relatedDeletions: outcome.relatedDeletions };
    },
  });

  // A CMC data-grant narrowed by the plugin (a consent scope update) re-cuts
  // its live OAuth sessions at once, as `accesses.update` does for the
  // owner's own edits, and narrows the accesses made through it (the
  // counterparty's; `accesses.update` refuses to leave one wider than its
  // managing access, a consent withdrawn must not depend on them). Non-fatal: the update stands; a session not re-cut
  // here is at its next refresh.
  // Every access a plugin creates, and every change of the permissions or the
  // expiry of one, leaves its audit record (a change of `clientData` alone,
  // the plugin's own marks, does not).
  type AdapterCreate = (userId: string, params: Record<string, unknown>) => Promise<PluginAccess>;
  // A versioned change (permissions, the adapter's rule) also does what
  // `accesses.update` does once it is written: the breach-scope index, the
  // scopes of the access's webhooks, the change notifications.
  type AdapterUpdate = (userId: string, params: { id: string; update: Record<string, unknown> }) => Promise<PluginAccess>;
  const updatable = cmcMallAccessesAdapter as unknown as { create: AdapterCreate; update: AdapterUpdate };
  const adapterCreate = updatable.create.bind(updatable);
  updatable.create = async (userId, params) => {
    const created = await adapterCreate(userId, params);
    await recordAccessWrite(userId, 'accesses.created', { source: pluginOf(created), cause: 'plugin', access: created });
    return created;
  };
  const adapterUpdate = updatable.update.bind(updatable);
  updatable.update = async (userId, params) => {
    const before = params?.update != null && RECORDED_FIELDS.some((field) => field in params.update)
      ? await fromCallback((cb: NodeCallback) => storageLayer.accesses.findOne({ id: userId }, { id: params.id }, null, cb)) as PluginAccess | null
      : null;
    const updated = await adapterUpdate(userId, params);
    // The accesses made through it that could not be narrowed (the caller
    // reports the change as not done, and its retry runs this again).
    let narrowingFailed: string[] = [];
    if (Array.isArray(params?.update?.permissions)) {
      let username: string | undefined;
      try {
        username = (await usersRepository.getUserById(userId))?.username;
        if (username != null) narrowingFailed = (await reconcileSessionsOfGrant({ id: userId, username }, params.id, { managed: true })).failed;
      } catch (err: unknown) {
        getLogger('cmc:mall-accesses-adapter').warn(`OAuth sessions of access ${params.id} not re-cut after its update: ${(err as Error)?.message ?? err}`);
        narrowingFailed = [params.id];
      }
      if (username != null && before != null && (updated.serial ?? null) !== (before.serial ?? null)) {
        try {
          await afterVersionedUpdate({ id: userId, username }, updated);
        } catch (err: unknown) {
          getLogger('cmc:mall-accesses-adapter').warn(`access ${params.id}: not everything that follows its update was done: ${(err as Error)?.message ?? err}`);
        }
      }
    }
    // A plugin may write back the permissions an access already has.
    const changed = before == null ? [] : RECORDED_FIELDS.filter((field) => field in params.update && !sameValue(field, before[field], params.update[field]));
    if (changed.length > 0) {
      await recordAccessWrite(userId, 'accesses.changed', {
        source: pluginOf(updated), cause: 'plugin', access: { id: params.id, type: before?.type, clientData: updated?.clientData ?? before?.clientData }, changed
      });
    }
    return narrowingFailed.length > 0 ? { ...updated, narrowingFailed } : updated;
  };

  async function afterVersionedUpdate (user: { id: string; username: string }, updated: PluginAccess): Promise<void> {
    await reindexAccessNonFatal(user.username, updated as Parameters<typeof reindexAccessNonFatal>[1]);
    try {
      await rescopeWebhooksOfAccess({ name: 'local-delivery', ip: null }, user, { id: updated.id, token: updated.token }, webhooksRepository, storageLayer);
    } catch (err: unknown) {
      getLogger('cmc:mall-accesses-adapter').warn(`webhooks of access ${updated.id} not re-scoped after its update: ${(err as Error)?.message ?? err}`);
    }
    const wire = composeWireAccess(updated as Parameters<typeof composeWireAccess>[0]);
    pubsub.notifications.emit(user.username, USERNAME_BASED_ACCESSES_CHANGED);
    notifyScopedAccessChange(user.username, wire as Parameters<typeof notifyScopedAccessChange>[1], 'update');
    pubsub.notifications.emit(user.username, { type: ACCESS_UPDATED, accessId: wire.id, serial: updated.serial });
  }

  // Mall uses class-instance getters for streams/events, so a plain
  // Object.assign would drop them — forward them via getters instead.
  const composed: MallLike = {
    get streams () { return mall.streams; },
    get events () { return mall.events; },
    accesses: cmcMallAccessesAdapter,
  };
  cached = composed;
  return composed;
}

/**
 * Whether the CMC background work may write for the account: 'active' while
 * the users index names it and the core holds no erasure record for it,
 * 'gone' once the index entry is removed, 'erasing' when the index still names
 * it but an erasure has started (during the erasure's steps, or for good when
 * an erasure stopped half way). The erasure writes its record before its
 * first step and removes the index entry before any data, so a write this
 * check allows lands either before the erasure's data removal (and is removed
 * with the rest) or, at worst, when the whole erasure ran between this check
 * and the write.
 */
async function cmcAccountStatus (userId: string): Promise<'active' | 'gone' | 'erasing'> {
  const usersRepository = await getUsersRepository();
  const [username, erasure] = await Promise.all([
    usersRepository.getUsernameForUserId(userId),
    (async () => (await getErasuresLocal()).get(userId))(),
  ]);
  if (username == null) return 'gone';
  return erasure == null ? 'active' : 'erasing';
}

/**
 * Deps for recreating the reserved CMC streams of the account a request names
 * (`cmc.recreateReservedParents` / `cmc.reservedStreamRecovery`): never for an
 * account that is gone or being erased. The status is read only when a
 * reserved stream was found missing, never on the normal path.
 */
function cmcReservedRecoveryDeps (mall: ReservedParentsDeps['mall'], logger: ReservedParentsDeps['logger']): ReservedParentsDeps {
  return {
    mall,
    logger,
    accountActive: async (userId: string) => (await cmcAccountStatus(userId)) === 'active',
  };
}

/**
 * How long the account id list of `cmcLoopUserIds` is kept before the users
 * index is listed again. The retry loop and the member ledger pass each call
 * it every minute: a full listing of the users index on each call costs two
 * table scans a minute on a large core.
 *
 * The cost of the delay: a record queued for an account created after the
 * last listing waits at most this long (plus one loop interval, see
 * cmc/src/bootRetryLoop.ts) for its first loop attempt, well
 * inside its stale threshold (2 h for a trigger record, 30 h for a delivery);
 * an expired shared secret of such an account is scrubbed at the next pass
 * after it (its expiry is decided when it is read anyway). An account whose
 * erasure finished meanwhile may stay listed this long: a pass for it finds
 * no record (its data is gone) or fails and is logged, and every background
 * write for it is dropped (`guardCmcBackgroundWrites`). There is no hook to drop the list at
 * a registration or an erasure: they run on any worker or in a tool, the
 * loop on one designated worker.
 */
const LOOP_ACCOUNT_IDS_TTL_MS = 10 * 60 * 1000;

let loopAccountIds: { ids: string[]; at: number } | null = null;
let loopAccountIdsRead: Promise<string[]> | null = null;
// Bumped by a reset: a listing started before it is not kept.
let loopAccountIdsGeneration = 0;

/** Every account id of the core, from the users index, listed at most once per `LOOP_ACCOUNT_IDS_TTL_MS`. */
async function loopAccountIdsOfCore (now: number): Promise<string[]> {
  if (loopAccountIds != null && now - loopAccountIds.at < LOOP_ACCOUNT_IDS_TTL_MS) return loopAccountIds.ids;
  if (loopAccountIdsRead == null) {
    const generation = loopAccountIdsGeneration;
    const read = (async () => {
      const users = await (await getUsersRepository()).getAllUsersIdAndName();
      const ids = users.map((u: { id: string }) => u.id);
      if (generation === loopAccountIdsGeneration) loopAccountIds = { ids, at: now };
      return ids;
    })();
    loopAccountIdsRead = read;
    // Cleared whatever the outcome: a failed listing is tried again at the next call.
    read.then(() => { if (loopAccountIdsRead === read) loopAccountIdsRead = null; },
      () => { if (loopAccountIdsRead === read) loopAccountIdsRead = null; });
  }
  return await loopAccountIdsRead;
}

/** Forget the kept account id list: the next `cmcLoopUserIds` lists the users index again (tests). */
function resetCmcLoopUserIds (): void {
  loopAccountIds = null;
  loopAccountIdsRead = null;
  loopAccountIdsGeneration++;
}

/**
 * The accounts the CMC retry loop and member ledger pass visit (and the scrub
 * of expired shared secrets): every account of the core but those with an
 * erasure record. An account whose erasure stopped half way would otherwise
 * have its queued deliveries re-sent on every tick, their bookkeeping writes
 * being refused (see the guard below). The account ids are kept for
 * `LOOP_ACCOUNT_IDS_TTL_MS`, shared by every caller of this process; the
 * erasure records are read at each call, so an account being erased is never
 * visited, whatever the age of the list.
 */
async function cmcLoopUserIds (opts: { now?: number } = {}): Promise<string[]> {
  const [ids, erasures] = await Promise.all([
    loopAccountIdsOfCore(opts.now ?? Date.now()),
    (async () => (await getErasuresLocal()).listAll())(),
  ]);
  const erasing = new Set(erasures.map((r: { userId: string }) => r.userId));
  return ids.filter((id: string) => !erasing.has(id));
}

/**
 * `mall` for the CMC work that runs outside the request that started it
 * (dispatch, retry loop, member sweep, accesses post-hooks, delegation detach
 * notice, stream-delete narrowing): its creates and updates are dropped for
 * an account that is gone or being erased (see cmc's accountWriteGuard.ts).
 * Request-time hooks keep the plain mall: they run for an account the request
 * just authenticated.
 */
function guardCmcBackgroundWrites<M extends object> (mall: M): M {
  return cmc.guardAccountWrites(mall, { accountStatus: cmcAccountStatus, logger: getLogger('cmc:account-guard') });
}

let cachedBackground: Promise<MallLike> | null = null;

/** The composed mall of `buildMallForCmc`, guarded for background work. */
function buildBackgroundMallForCmc (): Promise<MallLike> {
  if (cachedBackground == null) {
    cachedBackground = buildMallForCmc().then((m) => guardCmcBackgroundWrites(m));
    cachedBackground.catch(() => { cachedBackground = null; });
  }
  return cachedBackground;
}

export { buildMallForCmc, buildBackgroundMallForCmc, guardCmcBackgroundWrites, cmcAccountStatus, cmcReservedRecoveryDeps, cmcLoopUserIds, resetCmcLoopUserIds, LOOP_ACCOUNT_IDS_TTL_MS, invalidateCmcAccessCache };
