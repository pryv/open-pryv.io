/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { CmcLogger, CmcAccessLike as AccessRow } from './_types.ts';

/**
 * CMC plugin: `mall.accesses` adapter.
 *
 * The Mall doesn't expose `accesses`: those live in
 * `storageLayer.accesses` with a callback-style interface
 * (`insertOne(user, data, cb)`). The CMC handlers were written
 * against a clean promise-based `mall.accesses.{create, get, update,
 * delete}` shape so they could be unit-tested with simple fakes.
 *
 * This adapter wraps `storageLayer.accesses` into that shape, plus
 * builds the `apiEndpoint` on returned rows (which CMC needs for
 * outbound delivery to peers).
 *
 * Constructed once by the api-server (methods/helpers/cmcMall.ts), which
 * hands it to the plugin as the `accesses` group of the mall every CMC
 * handler and hook receives.
 *
 * NOTE: this adapter is intentionally minimal: it does NOT enforce
 * the chain rules / composite-id semantics that the full
 * `accesses.update` method path applies; the calling handler does.
 * What CMC uses it for, among others:
 *   - create: capability access (capabilityMintHook), data-grant
 *     access (handleAccept), back-channel access (handleIncomingAccept).
 *   - get / getOne: find the relationship accesses (handleChat,
 *     handleSystem, handleRevoke, the incoming handlers).
 *   - delete: tear down access pair on revoke.
 *   - update: scope-change application (handleSystemScopeUpdate
 *     local-apply branch), relationship heals, and the plugin's own marks in
 *     `clientData`. A change of permissions is versioned as by
 *     `accesses.update` (see `update`).
 *   - rotateDelegateToken: the delegation plugin's delegate token rotation.
 */

const require = createRequire(import.meta.url);
type AccessQuery = Record<string, unknown>;
type AccessUpdate = Record<string, unknown>;
type AccessOptions = Record<string, unknown>;
type UserRef = { id: string };
type Cb<T = unknown> = (err: Error | null, result?: T) => void;

type StorageLayerAccesses = {
  insertOne: (user: UserRef, accessData: AccessRow, cb: Cb<AccessRow>, opts?: AccessOptions) => void;
  findOne?: (user: UserRef, query: AccessQuery, opts: AccessOptions, cb: Cb<AccessRow | null>) => void;
  find?: (user: UserRef, query: AccessQuery, opts: AccessOptions, cb: Cb<AccessRow[]>) => void;
  updateOne?: (user: UserRef, query: AccessQuery, update: AccessUpdate, cb: Cb<unknown>) => void;
  // The versioned update (history row and head, together, while at `serial`); null: not written.
  updateVersioned?: (user: UserRef, target: { id: string; serial: number | null }, update: AccessUpdate, cb: Cb<unknown>) => void;
  removeOne?: (user: UserRef, query: AccessQuery, cb: Cb<unknown>) => void;
};

type ApiEndpointBuilder = (username: string, token: string) => string;

type AdapterDeps = {
  storageAccesses: StorageLayerAccesses;
  apiEndpointBuild: ApiEndpointBuilder;
  resolveUsername: (userId: string) => Promise<string | undefined> | string | undefined;
  tokenGen?: () => string;
  /**
   * Best-effort cache invalidation: called by update/delete after the
   * storage write succeeds. The api-server wires this to clear the
   * per-user access-logic cache (`cache.unsetAccessLogic`) so
   * subsequent token-auth resolutions on the updated access see fresh
   * permissions. `accessToken` (when available) lets the implementation
   * broadcast the invalidation to OTHER workers even if the calling
   * worker never cached the access itself; without it, a worker that
   * handled the write but not the original auth would skip the
   * cross-worker unset and siblings would serve stale permissions until
   * cache TTL. No-op when undefined (e.g. unit tests).
   */
  invalidateAccessCache?: (userId: string, accessId: string, accessToken?: string) => void | Promise<void>;
  logger?: CmcLogger;
  /**
   * The route's own deletion (api-server helpers/accessDeletion.ts): a soft
   * delete with its deletion record, the webhook cascade, the alias release,
   * the breach-scope tombstone, the cache bust on every worker and the
   * cascade to the accesses the deleted one manages. When wired, `delete`
   * goes through it and the fallback below (a bare row removal with its own
   * cascade, for unit fakes) is not used.
   */
  deleteAccess?: (userId: string, accessId: string) => Promise<{ id: string; relatedDeletions: Array<{ id: string }> }>;
};

const { fromCallback } = require('utils');
const { managedAccessesOf } = require('business/src/accesses/refs.ts');
const { sameEntries } = require('business/src/accesses/permissionSet.ts');

/**
 * Fields an update through this adapter never writes: the plugin never
 * rotates a token (a link already handed out must keep answering), never
 * renames a row, and the storage computes `integrity` itself. The one token
 * write is `rotateDelegateToken`, for a delegate token access only.
 */
const UPDATE_FORBIDDEN_FIELDS = ['token', 'id', 'integrity', 'serial', 'headId', 'modifiedBySerial'];

/** Attempts at a versioned write another writer overtakes, before it is reported. */
const VERSIONED_UPDATE_ATTEMPTS = 5;

/** The access is not at the serial the caller decided on; `currentSerial` is the one it is at (null: never updated). */
class StaleAccessError extends Error {
  id = 'stale-resource' as const;
  currentSerial: number | null;
  constructor (accessId: string, currentSerial: number | null) {
    super('cmc-mall-accesses-adapter: access ' + accessId + ' is not at the expected serial');
    this.name = 'StaleAccessError';
    this.currentSerial = currentSerial;
  }
}

/** The access of an update is gone (deleted since the caller read it): nothing is written. */
class AccessGoneError extends Error {
  id = 'unknown-resource' as const;
  constructor (accessId: string) {
    super('cmc-mall-accesses-adapter: no access ' + accessId + ' to update');
    this.name = 'AccessGoneError';
  }
}

/**
 * `clientData.delegation.kind` of a delegate token access (the delegation
 * plugin's marker): the only access `rotateDelegateToken` writes a token to.
 */
const DELEGATE_PAT_KIND = 'delegate-pat';

/** `update` without the forbidden fields, top level and under `$set` / `$unset`; the names dropped. */
function withoutForbiddenFields (update: AccessUpdate): { update: AccessUpdate; dropped: string[] } {
  const dropped: string[] = [];
  const strip = (obj: Record<string, unknown>, prefix: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (UPDATE_FORBIDDEN_FIELDS.includes(k)) { dropped.push(prefix + k); continue; }
      out[k] = v;
    }
    return out;
  };
  const out = strip(update ?? {}, '');
  for (const op of ['$set', '$unset']) {
    if (out[op] == null || typeof out[op] !== 'object') continue;
    const kept = strip(out[op] as Record<string, unknown>, op + '.');
    if (Object.keys(kept).length > 0) out[op] = kept; else delete out[op];
  }
  return { update: out, dropped };
}

/**
 * Build a `mall.accesses`-shaped object backed by storageLayer.accesses.
 *
 * Returns an object with `create / get / update / delete` matching the
 * MallLike shape used throughout the CMC handlers.
 */
function createMallAccessesAdapter (deps: AdapterDeps) {
  const { storageAccesses, apiEndpointBuild, resolveUsername } = deps;
  // A bearer secret: from node:crypto, not an id library.
  const tokenGen = deps.tokenGen ?? (() => require('storages/interfaces/_shared/secureToken.ts').secureToken());

  // The versioned writes of one access run one after the other in this process.
  const versionedWrites = new Map<string, Promise<unknown>>();
  async function oneAtATime<T> (key: string, work: () => Promise<T>): Promise<T> {
    const run = (versionedWrites.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => undefined);
    versionedWrites.set(key, settled);
    try {
      return await run;
    } finally {
      if (versionedWrites.get(key) === settled) versionedWrites.delete(key);
    }
  }

  /**
   * An update that sets `permissions`. When it changes them, what
   * `accesses.update` does: the row as it stands is kept as a history row, the
   * serial is raised and the modification stamped (`modifiedBy`, `system`
   * unless the caller says who asked), together and only at the serial read:
   * overtaken by another writer (an `accesses.update`, another worker), it is
   * made again on the row as it is then, or refused when the caller named a
   * serial. When it changes nothing (a delivery made again),
   * or on a personal access, the rest of the update is written in place.
   */
  async function updatePermissions (userId: string, id: string, update: AccessUpdate, expectedSerial: number | null | undefined, modifiedBySerial: number | null): Promise<void> {
    const user = { id: userId };
    const { modifiedBy, ...fields } = update;
    for (let attempt = 1; ; attempt++) {
      const head = await fromCallback((cb: Cb<AccessRow | null>) =>
        storageAccesses.findOne!(user, { id }, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow | null;
      const serial = head?.serial ?? null;
      if (head != null && expectedSerial !== undefined && serial !== expectedSerial) throw new StaleAccessError(id, serial);
      if (head == null) throw new AccessGoneError(id);
      if (head.type === 'personal' || sameEntries(head.permissions, fields.permissions)) {
        await fromCallback((cb: Cb<unknown>) => storageAccesses.updateOne!(user, { id, deleted: null }, fields, cb));
        return;
      }
      const written = await fromCallback((cb: Cb<unknown>) =>
        storageAccesses.updateVersioned!(user, { id, serial }, {
          ...fields, modifiedBy: modifiedBy ?? 'system', modifiedBySerial, serial: (serial ?? 0) + 1,
        }, cb));
      if (written != null) return;
      if (attempt >= VERSIONED_UPDATE_ATTEMPTS) throw new Error('cmc-mall-accesses-adapter: access ' + id + ' is updated by others at the same time');
    }
  }

  return {
    /**
     * Create a shared access. Returns the persisted access with
     * `apiEndpoint` populated for outbound delivery.
     */
    async create (userId: string, params: Partial<AccessRow> & { name?: string; permissions?: unknown[]; clientData?: Record<string, unknown>; createdBy?: string; modifiedBy?: string; expires?: number }): Promise<AccessRow> {
      const username = await Promise.resolve(resolveUsername(userId));
      if (username == null) {
        throw new Error('cmc-mall-accesses-adapter: cannot resolve username for userId=' + userId);
      }
      const now = Date.now() / 1000;
      const accessData: AccessRow = {
        id: params.id ?? '',
        token: params.token ?? tokenGen(),
        name: params.name,
        type: params.type ?? 'shared',
        permissions: params.permissions ?? [],
        clientData: params.clientData ?? {},
        created: now,
        createdBy: params.createdBy ?? 'system',
        modified: now,
        modifiedBy: params.modifiedBy ?? 'system',
      };
      if (params.expires != null) accessData.expires = params.expires;
      // Server-only, sealed by the storage, never returned by the API.
      if (params.peerEndpoints != null) accessData.peerEndpoints = params.peerEndpoints;
      const inserted = await fromCallback((cb: Cb<AccessRow>) =>
        storageAccesses.insertOne({ id: userId }, accessData, cb)) as AccessRow;
      const result: AccessRow = { ...inserted };
      result.apiEndpoint = apiEndpointBuild(username, result.token as string);
      return result;
    },

    /**
     * List accesses for a user, ordered by name (the storage's default
     * order, not creation order). `query` is ignored: every access is
     * returned (CMC code filters client-side on clientData.cmc.role). Rows
     * carry `apiEndpoint` (same stamping as create) so handlers reusing an
     * existing access (e.g. an accept re-dispatch finding its own prior
     * data-grant) have a delivery target without a second storage
     * round-trip.
     */
    async get (userId: string, _query?: AccessQuery): Promise<AccessRow[]> {
      if (storageAccesses.find == null) {
        throw new Error('cmc-mall-accesses-adapter: storageAccesses.find not available');
      }
      const accesses = await fromCallback((cb: Cb<AccessRow[]>) =>
        storageAccesses.find!({ id: userId }, {}, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow[];
      const username = await Promise.resolve(resolveUsername(userId));
      if (username == null) return accesses;
      return accesses.map((a) => (a.token != null
        ? { ...a, apiEndpoint: apiEndpointBuild(username, a.token as string) }
        : a));
    },

    /**
     * Read one access by id (same projection and `apiEndpoint` stamping as
     * `get`). Null when there is no such access.
     */
    async getOne (userId: string, params: { id: string }): Promise<AccessRow | null> {
      if (storageAccesses.findOne == null) {
        throw new Error('cmc-mall-accesses-adapter: storageAccesses.findOne not available');
      }
      const access = await fromCallback((cb: Cb<AccessRow | null>) =>
        storageAccesses.findOne!({ id: userId }, { id: params.id }, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow | null;
      if (access == null) return null;
      const username = await Promise.resolve(resolveUsername(userId));
      if (username == null || access.token == null) return access;
      return { ...access, apiEndpoint: apiEndpointBuild(username, access.token) };
    },

    /**
     * Update an access. Minimal shape: { id, update: { permissions?,
     * clientData?, peerEndpoints?, name?, expires? } }. Does NOT enforce the chain rules of
     * the api-server's own accesses.update; the caller does.
     *
     * A change of `permissions` is versioned as by accesses.update (history
     * row, serial raised, `update.modifiedBy` / `modifiedBySerial` stamped);
     * anything else (the plugin's own marks) is written in place. With
     * `expectedSerial`, refused (`StaleAccessError`, id `stale-resource`)
     * when the access is at another one. An update of an access that is gone
     * (deleted before or during the call) is refused (`AccessGoneError`, id
     * `unknown-resource`).
     */
    async update (userId: string, params: { id: string; update: AccessUpdate; expectedSerial?: number | null; modifiedBySerial?: number | null }): Promise<AccessRow> {
      if (storageAccesses.updateOne == null) {
        throw new Error('cmc-mall-accesses-adapter: storageAccesses.updateOne not available');
      }
      const username = await Promise.resolve(resolveUsername(userId));
      const allowed = withoutForbiddenFields(params.update);
      if (allowed.dropped.length > 0) {
        deps.logger?.warn?.('cmc/mall-accesses-adapter: update fields dropped (never written through this path)', {
          userId, accessId: params.id, fields: allowed.dropped,
        });
      }
      const update: AccessUpdate = { ...allowed.update, modified: Date.now() / 1000 };
      if (Array.isArray(update.permissions) && storageAccesses.findOne != null && storageAccesses.updateVersioned != null) {
        await oneAtATime(userId + ' ' + params.id, () => updatePermissions(userId, params.id, update, params.expectedSerial, params.modifiedBySerial ?? null));
      } else {
        await fromCallback((cb: Cb<unknown>) =>
          storageAccesses.updateOne!({ id: userId }, { id: params.id, deleted: null }, update, cb));
      }
      // Re-read the updated access for the caller (also provides the
      // token for cross-worker cache invalidation below). A failed re-read
      // is reported to the caller only after the invalidation: the write
      // has committed.
      let after: AccessRow | null = null;
      let reReadError: unknown = null;
      if (storageAccesses.findOne != null) {
        try {
          after = await fromCallback((cb: Cb<AccessRow | null>) =>
            storageAccesses.findOne!({ id: userId }, { id: params.id }, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow | null;
        } catch (err: unknown) {
          reReadError = err;
        }
        if (after != null && username != null && after.token != null) {
          after.apiEndpoint = apiEndpointBuild(username, after.token);
        }
      }
      // Cache invalidation: without this the per-user access-logic
      // cache keeps stale permissions and subsequent token-auth
      // resolutions on the updated access miss the new scope until
      // the cache TTL expires. The token lets the invalidation reach
      // OTHER workers even when this worker never cached the access.
      // Best-effort; failure logged but not fatal.
      try {
        await deps.invalidateAccessCache?.(userId, params.id, after?.token ?? undefined);
      } catch (err: unknown) {
        deps.logger?.warn?.('cmc/mall-accesses-adapter: cache invalidation failed (update)', {
          userId, accessId: params.id, error: String((err as Error)?.message || err),
        });
      }
      if (reReadError != null) throw reReadError;
      if (after != null) return after;
      // Read back as nothing: the access was deleted meanwhile and the write
      // matched no row. Refused as the permissions path refuses it.
      if (storageAccesses.findOne != null) throw new AccessGoneError(params.id);
      return { id: params.id, ...update } as AccessRow;
    },

    /**
     * Rotate the token of a delegate token access (a `type: 'personal'`
     * access carrying the delegation plugin's `delegate-pat` marker) to a new
     * session id, the one path of this adapter that writes a token: `update`
     * never does. The write is a compare-and-set on the token read by the
     * caller (`previousToken`): when another issue rotated it first, nothing is
     * written and the row is returned with the token it holds. Any other
     * access (no marker, another kind, not personal) is refused with nothing
     * written. Returns the row as stored after the call, with its
     * `apiEndpoint`, and `rotated` saying whether this call wrote it. The old
     * token is dropped from the access cache of every worker. `modifiedBy` is
     * left as it is and no access-write record is made: the token issue that
     * calls this is itself audited on the account, and a token is never part
     * of a record.
     */
    async rotateDelegateToken (userId: string, params: { id: string; previousToken: string; token: string }): Promise<{ rotated: boolean; access: AccessRow }> {
      if (storageAccesses.updateOne == null || storageAccesses.findOne == null) {
        throw new Error('cmc-mall-accesses-adapter: storageAccesses.updateOne / findOne not available');
      }
      if (typeof params.token !== 'string' || params.token === '' || typeof params.previousToken !== 'string' || params.previousToken === '') {
        throw new Error('cmc-mall-accesses-adapter: rotateDelegateToken needs the previous and the new token');
      }
      const readRow = async (): Promise<AccessRow | null> => await fromCallback((cb: Cb<AccessRow | null>) =>
        storageAccesses.findOne!({ id: userId }, { id: params.id }, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow | null;
      const row = await readRow();
      if (row == null) throw new Error('cmc-mall-accesses-adapter: no access ' + params.id + ' to rotate');
      const marker = (row.clientData as { delegation?: { kind?: unknown } } | null | undefined)?.delegation;
      if (row.type !== 'personal' || marker == null || marker.kind !== DELEGATE_PAT_KIND) {
        throw new Error('cmc-mall-accesses-adapter: only a delegate token access has its token rotated');
      }
      let rotated = false;
      if (row.token === params.previousToken && params.token !== params.previousToken) {
        const written = await fromCallback((cb: Cb<unknown>) =>
          storageAccesses.updateOne!({ id: userId }, { id: params.id, token: params.previousToken }, { token: params.token, modified: Date.now() / 1000 }, cb));
        rotated = written != null;
      }
      if (rotated) {
        try {
          await deps.invalidateAccessCache?.(userId, params.id, params.previousToken);
        } catch (err: unknown) {
          deps.logger?.warn?.('cmc/mall-accesses-adapter: cache invalidation failed (token rotation)', {
            userId, accessId: params.id, error: String((err as Error)?.message || err),
          });
        }
      }
      const after = await readRow();
      if (after == null) throw new Error('cmc-mall-accesses-adapter: access ' + params.id + ' vanished during its token rotation');
      const username = await Promise.resolve(resolveUsername(userId));
      if (username != null && after.token != null) after.apiEndpoint = apiEndpointBuild(username, after.token);
      return { rotated, access: after };
    },

    /**
     * Delete an access. Storage layer removes the row + access cache
     * is invalidated so a subsequent token-auth resolution doesn't
     * resurrect the access from cache.
     *
     * Deleting a non-personal access (a data grant minted as `app`, which
     * the requester may have used to create `shared` sub-accesses) takes
     * the accesses it manages with it, as the `accesses.delete` route does:
     * a consent withdrawn through any CMC path must leave no credential
     * derived from the grant behind. The managed accesses are removed
     * FIRST, so a failure part-way leaves the grant in place for a retry
     * rather than live sub-accesses whose grant is gone; once the grant is
     * gone from storage and from every worker's cache, a second pass removes
     * what was created through it in the meantime. Each removal invalidates
     * the access cache with the token, like the parent's. The ids removed
     * this way are returned as `relatedDeletions`.
     *
     * A row that cannot be read is not deleted: without its type the
     * cascade cannot be decided, and a grant removed alone is exactly what
     * this cascade exists to prevent. The caller's retry path applies.
     *
     * In production `deps.deleteAccess` is the route's own deletion (see
     * AdapterDeps): the access and its managed ones are soft-deleted with
     * their deletion records (they appear under `includeDeletions`), their
     * webhooks deleted, aliases released, the breach-scope index tombstoned.
     * The code below is the fallback for a wiring without it (unit fakes): a
     * bare row removal with the same cascade.
     */
    async delete (userId: string, params: { id: string }): Promise<{ id: string; relatedDeletions: Array<{ id: string }> }> {
      if (deps.deleteAccess != null) {
        return await deps.deleteAccess(userId, params.id);
      }
      if (storageAccesses.removeOne == null) {
        throw new Error('cmc-mall-accesses-adapter: storageAccesses.removeOne not available');
      }
      // Read the row BEFORE removal: its token lets the cache invalidation
      // be broadcast cross-worker (a sibling worker serving a deleted access
      // from cache is the security-relevant variant of the stale read), and
      // its type says whether the accesses it created go with it.
      let row: AccessRow | null = null;
      if (storageAccesses.findOne != null) {
        row = await fromCallback((cb: Cb<AccessRow | null>) =>
          storageAccesses.findOne!({ id: userId }, { id: params.id }, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow | null;
      }
      const cascades = row != null && row.type !== 'personal' && storageAccesses.find != null;
      const removed: AccessRow[] = [];
      if (cascades) await removeManaged();
      await fromCallback((cb: Cb<unknown>) =>
        storageAccesses.removeOne!({ id: userId }, { id: params.id }, cb));
      await invalidate(params.id, row?.token ?? undefined);
      // Created through the grant between the pass above and its removal:
      // nothing can be minted through it any more, so this pass is final.
      if (cascades) await removeManaged();
      if (removed.length > 0) {
        deps.logger?.info?.('cmc/mall-accesses-adapter: deleted the accesses managed by the deleted access', {
          userId, accessId: params.id, relatedAccessIds: removed.map((a) => a.id),
        });
      }
      return { id: params.id, relatedDeletions: removed.map((a) => ({ id: a.id })) };

      async function removeManaged (): Promise<void> {
        const all = await fromCallback((cb: Cb<AccessRow[]>) =>
          storageAccesses.find!({ id: userId }, {}, { projection: { calls: 0, deleted: 0 } }, cb)) as AccessRow[];
        for (const child of managedAccessesOf(all ?? [], params.id, Date.now() / 1000)) {
          await fromCallback((cb: Cb<unknown>) =>
            storageAccesses.removeOne!({ id: userId }, { id: child.id }, cb));
          await invalidate(child.id, child.token ?? undefined);
          removed.push(child);
        }
      }

      async function invalidate (accessId: string, accessToken: string | undefined): Promise<void> {
        try {
          await deps.invalidateAccessCache?.(userId, accessId, accessToken);
        } catch (err: unknown) {
          deps.logger?.warn?.('cmc/mall-accesses-adapter: cache invalidation failed (delete)', {
            userId, accessId, error: String((err as Error)?.message || err),
          });
        }
      }
    },
  };
}

export {
  createMallAccessesAdapter,
  StaleAccessError,
};
