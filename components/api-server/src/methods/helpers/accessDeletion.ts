/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import cache from 'cache';
import timestamp from 'unix-timestamp';
import { fromCallback } from 'utils';
import { pubsub, WEBHOOKS_DELETE, USERNAME_BASED_ACCESSES_CHANGED } from 'messages';
import { getStorageLayer } from 'storage';
import { getLogger } from '@pryv/boiler';
import { getUsersRepository } from 'business/src/users/index.ts';
import { isAddressAliasShape } from 'business/src/users/aliasShape.ts';
import { managedAccessesOf, isManagedBy, parseAccessRef } from 'business/src/accesses/refs.ts';
import { withoutCredentialUrls } from 'business/src/accesses/credentialUrls.ts';
import { isPlatformAccess } from 'business/src/accesses/managedStorePolicy.ts';
import WebhooksRepository from 'business/src/webhooks/repository.ts';
import { tombstoneAccessesNonFatal } from 'platform/src/accessIndex.ts';
import * as storages from 'storages';
import * as oauthStorage from 'oauth2/src/storage.ts';
import type { PlatformDB } from '../../../../../storages/interfaces/platformStorage/PlatformDB.ts';

/**
 * The deletion of an access and of what it manages, with every side effect
 * the `accesses.delete` route owes: the webhooks of each deleted access are
 * deleted and their running copies stopped, the rows are soft-deleted (a
 * deletion record stays, readable with `includeDeletions`), each deleted
 * token is dropped from every worker's access cache after the write, an
 * access created through the deleted one in the meantime goes in a final
 * pass, the aliases are released, the breach-scope index is tombstoned and
 * the account's socket clients are told.
 *
 * One implementation for the route and for the plugins (the CMC and
 * delegation teardowns delete through the mall accesses adapter, which calls
 * this): a consent withdrawn through any path leaves the same deletion record
 * in the accesses store as a plain `accesses.delete`. The audit record is the
 * caller's: the row of the API call, or `deleteAccessChainRecorded`
 * (accessWriteAudit.ts) for every other caller.
 */

type AccessRow = {
  id: string;
  type?: string;
  token?: string;
  alias?: string;
  expires?: number | null;
  created?: number;
  modified?: number;
  createdBy?: string;
  permissions?: Array<{ streamId?: string }>;
  clientData?: Record<string, unknown> | null;
  peerEndpoints?: unknown;
};

type DeletionUser = { id: string; username: string };
type NodeCallback = (err: Error | null, result?: unknown) => void;
type IndexAccessInput = { id?: unknown; type?: unknown; expires?: unknown; created?: unknown; modified?: unknown };

const dbFindOptions = { projection: { calls: 0, deleted: 0 } };

/**
 * Scoped notification: the changed access id, type and the streams it
 * grants, so a notification engine can match standing accesses-kind scopes.
 * Additive to the coarse USERNAME_BASED_ACCESSES_CHANGED signal. (A deletion
 * carries the id only.)
 */
function notifyScopedAccessChange (username: string, access: { id?: string; type?: string; permissions?: Array<{ streamId?: string }> } | null | undefined, changeType: string): void {
  if (access?.id == null) return;
  const permissions = Array.isArray(access.permissions) ? access.permissions : [];
  const streamIds = permissions.map((p) => p?.streamId).filter((s): s is string => s != null);
  pubsub.scopedNotifications.emit(username, {
    kind: 'accesses',
    changeType,
    access: { id: access.id, type: access.type, streamIds }
  });
}

type ScrubRepository = {
  updateOne: (user: DeletionUser, query: Record<string, unknown>, update: Record<string, unknown>, cb: NodeCallback) => void;
  findHistory?: (user: DeletionUser, baseId: string) => Promise<AccessRow[]>;
};

/**
 * A consent (CMC) relationship access keeps the counterparty's token-bearing
 * endpoints in its server-only `peerEndpoints` (and, written by an earlier
 * version, in `clientData.cmc`). The deletion record outlives the access
 * (`includeDeletions`, backups, exports), and so do the history rows its
 * updates snapshotted, so once the row is marked deleted the credentials
 * leave it and its history: `peerEndpoints` is unset, every URL user part in
 * `clientData` is removed (host and path kept) and the deletion row's own
 * token is unset (a deleted row never authenticates). Runs AFTER the delete,
 * so a delete that fails leaves the live access intact. One write per row
 * that holds a credential.
 */
async function scrubCredentialUrls (accessesRepository: ScrubRepository, user: DeletionUser, access: AccessRow): Promise<void> {
  type ScrubRow = { id: string; clientData?: Record<string, unknown> | null; peerEndpoints?: unknown; head: boolean };
  const rows: ScrubRow[] = [{ id: access.id, clientData: access.clientData, head: true }];
  if (accessesRepository.findHistory != null) {
    try {
      const history = await accessesRepository.findHistory(user, access.id);
      for (const h of history ?? []) if (typeof h?.id === 'string') rows.push({ id: h.id, clientData: h.clientData, peerEndpoints: h.peerEndpoints, head: false });
    } catch (_e) { /* the head row is still scrubbed */ }
  }
  for (const row of rows) {
    // The server-only peer endpoints (token-bearing): the storage drops them
    // from the deletion record and from the history it reaches; one still on
    // a history row goes here. The head's in-memory copy is kept: the CMC
    // delete hook notifies the peer with it.
    const peer = row.peerEndpoints != null;
    const scrubbed = row.clientData == null ? row.clientData : withoutCredentialUrls(row.clientData);
    const clientDataChanged = JSON.stringify(scrubbed) !== JSON.stringify(row.clientData);
    if (!clientDataChanged && !peer) continue;
    const update: Record<string, unknown> = { modified: timestamp.now() };
    if (clientDataChanged) update.clientData = scrubbed;
    if (peer) update.$unset = { peerEndpoints: 1 };
    if (row.head) update.token = null;
    await fromCallback((cb: NodeCallback) => { accessesRepository.updateOne(user, { id: row.id }, update, cb); });
    if (row.head) access.clientData = scrubbed as AccessRow['clientData'];
  }
}

/**
 * The scrub runs after the delete: a failure leaves the credential at rest
 * (the exposure that existed before the scrub) and must not abort the rest
 * of the chain (the late pass, the alias release, the tombstones, the
 * notifications), so it is logged per access and swallowed (a failing
 * head-row update skips that access's history rows).
 */
async function scrubOrWarn (accessesRepository: ScrubRepository, user: DeletionUser, access: AccessRow): Promise<void> {
  try {
    await scrubCredentialUrls(accessesRepository, user, access);
  } catch (err: unknown) {
    getLogger('accesses:deletion').warn('the credential scrub of a deleted access failed; its deletion record keeps the peer endpoint', {
      accessId: access.id, error: String((err as Error)?.message ?? err),
    });
  }
}

/**
 * An OAuth session access names the consent data-grant it was minted under
 * (`clientData.oauth.dataGrantId`, written by the OAuth routes only). A
 * withdrawn grant takes those sessions with it, and what they created,
 * instead of leaving their tokens valid until their own expiry.
 */
function isSessionOfGrant (access: AccessRow, grantBaseId: string): boolean {
  const oauth = access?.clientData?.oauth as { dataGrantId?: unknown } | undefined;
  return access?.type === 'app' && oauth?.dataGrantId === grantBaseId;
}

/**
 * An access bound to the consent grant `grantBaseId`: one of its sessions, or
 * an access one of its sessions created (stamped at its creation with the same
 * `clientData.oauth.dataGrantId`).
 */
function isBoundToGrant (access: AccessRow, grantBaseId: string): boolean {
  const oauth = access?.clientData?.oauth as { dataGrantId?: unknown } | undefined;
  return oauth?.dataGrantId === grantBaseId;
}

/**
 * A derived session (token exchange) of the session `sessionId`: deleting a
 * session deletes the sessions a resource server holds in its place
 * (`clientData.oauth.exchange.subjectAccessId`, written by the OAuth routes
 * only), at once, instead of leaving them valid until their own expiry.
 */
function isDerivedOf (access: AccessRow, sessionId: string): boolean {
  const oauth = access?.clientData?.oauth as { exchange?: { subjectAccessId?: unknown } } | undefined;
  return access?.type === 'app' && oauth?.exchange?.subjectAccessId === sessionId;
}

/**
 * The derived sessions of `sessionIds` not already in `known`, and what they
 * created (live), expired derived sessions included (they are deleted, not
 * left behind, like the sessions of a withdrawn grant).
 */
function derivedOfSessions (all: AccessRow[], sessionIds: string[], now: number, known: AccessRow[]): AccessRow[] {
  const seen = new Set<string>(known.map((a) => a.id).concat(sessionIds));
  const derived = all.filter((a) => !seen.has(a.id) && sessionIds.some((id) => isDerivedOf(a, id)));
  for (const d of derived) seen.add(d.id);
  const created = derived.flatMap((d) => managedAccessesOf(all, d.id, now)).filter((a) => {
    if (seen.has(a.id)) return false;
    seen.add(a.id);
    return true;
  });
  return derived.concat(created);
}

/**
 * The sessions obtained by exchanging one of `accesses` (token exchange of a
 * shared access: `dataGrantId` names the access, marked `accessExchange`),
 * not already in `known`. The sessions of the deleted access itself are its
 * grant's (`sessionsOfGrant`); these are those of every access deleted with
 * it (the shared accesses an app manages, what a grant's sessions created),
 * which end with them.
 */
function exchangeSessionsOf (all: AccessRow[], accesses: AccessRow[], known: AccessRow[]): AccessRow[] {
  const ids = new Set(accesses.map((a) => a.id));
  const seen = new Set(known.map((a) => a.id));
  return all.filter((a) => {
    const oauth = a?.clientData?.oauth as { dataGrantId?: unknown; accessExchange?: unknown } | undefined;
    return !seen.has(a.id) && a?.type === 'app' && oauth?.accessExchange === true &&
      typeof oauth.dataGrantId === 'string' && ids.has(oauth.dataGrantId);
  });
}

/** An OAuth session access: it names its consent grant. */
function isOAuthSession (access: AccessRow): boolean {
  const oauth = access?.clientData?.oauth as { dataGrantId?: unknown } | undefined;
  return access?.type === 'app' && typeof oauth?.dataGrantId === 'string';
}

/**
 * A deleted OAuth session ends its refresh chain: its index row (keyed by
 * the session token's hash) names the refresh token issued with it, which is
 * removed and marked revoked (a replay is refused without collapsing the
 * grant, a rotation in flight does not put it back), and the index row goes.
 * A session indexed before the index named its refresh token, or never
 * indexed, ends nothing (it still dies). Runs after the deletion committed;
 * a failure is logged, never thrown.
 *
 * The index row lives only as long as its session: deleting a session that
 * has already EXPIRED finds no row and ends nothing, so a refresh chain still
 * alive behind it continues (expired sessions are not listed by default, and
 * deleting the consent grant still ends every chain of the grant).
 */
async function endRefreshChainOf (sessionToken: string): Promise<void> {
  try {
    const platform = storages.platformDB as PlatformDB | undefined;
    if (platform == null) return;
    const index = await oauthStorage.getSessionIndex(platform, sessionToken);
    if (index == null) return;
    if (typeof index.refreshTokenHash === 'string' && index.refreshTokenHash.length > 0) {
      await oauthStorage.revokeRefreshByHash(platform, index.coreId, index.refreshTokenHash);
    }
    await oauthStorage.deleteSessionIndex(platform, sessionToken);
  } catch (err: unknown) {
    getLogger('accesses:deletion').error('ending the refresh chain of a deleted OAuth session failed; its refresh token stays usable until the next refresh re-reads the grant', {
      error: String((err as Error)?.message ?? err),
    });
  }
}

// Every session of the grant, expired ones included (as `revokeChain` does):
// an expired session can no longer authenticate, but it still holds the
// grant's alias, which is released only once no row carries it. Then what
// they created: the live accesses stamped with the grant, and those a session
// of the grant created before the stamp existed (matched by `createdBy`,
// expired sessions included).
function sessionsOfGrant (all: AccessRow[], grantBaseId: string, now: number, known: AccessRow[]): AccessRow[] {
  const seen = new Set<string>(known.map((a) => a.id).concat(grantBaseId));
  const sessions = all.filter((a) => !seen.has(a.id) && isSessionOfGrant(a, grantBaseId));
  for (const s of sessions) seen.add(s.id);
  const stamped = all.filter((a) => isBoundToGrant(a, grantBaseId) && !(a.expires != null && now > a.expires));
  const created = sessions.flatMap((s) => managedAccessesOf(all, s.id, now)).concat(stamped).filter((a) => {
    if (seen.has(a.id)) return false;
    seen.add(a.id);
    return true;
  });
  return sessions.concat(created);
}

/**
 * An expired access that an access being deleted manages is left in place
 * (it can no longer authenticate), except when it carries an alias of the
 * chain (an access created by an aliased one inherits its alias): it would
 * then hold that alias for ever, and the alias would never be released.
 */
function expiredAliasHolders (all: AccessRow[], deleting: AccessRow[], now: number): AccessRow[] {
  const ids = new Set(deleting.map((a) => a.id));
  const aliases = new Set(deleting.map((a) => a.alias).filter((a): a is string => typeof a === 'string'));
  if (aliases.size === 0) return [];
  return all.filter((a) => !ids.has(a.id) && a.expires != null && now > a.expires &&
    typeof a.alias === 'string' && aliases.has(a.alias) && [...ids].some((id) => isManagedBy(a, id)));
}

/**
 * The ids `deleteAccessChain` would delete for `id` (the access, what it
 * manages, the sessions of the grant and what they created), read only. A
 * caller whose teardown failed soft-deletes them bare, so the chain still
 * dies whole.
 */
async function accessChainIds (user: DeletionUser, id: string): Promise<string[]> {
  const storageLayer = await getStorageLayer();
  const all = await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(user, {}, dbFindOptions, cb)) as AccessRow[];
  const now = timestamp.now();
  const base = parseAccessRef(id).base;
  const related = managedAccessesOf(all, id, now);
  const grantSessions = sessionsOfGrant(all, base, now, related);
  // As deleteAccessChain: the sessions obtained by exchanging an access deleted with it.
  const sessions = grantSessions.concat(exchangeSessionsOf(all, related.concat(grantSessions), related.concat(grantSessions)));
  // As deleteAccessChain: the derived sessions of the access (a session)
  // and of the grant's sessions go too.
  const derived = derivedOfSessions(all, [base].concat(sessions.map((a) => a.id)), now, related.concat(sessions));
  const self = all.find((a) => a.id === base);
  const chain = (self != null ? [{ ...self, id: base }] : []).concat(related, sessions, derived);
  // As deleteAccessChain: expired accesses sharing the chain's alias go too.
  const pinning = expiredAliasHolders(all, chain, now);
  return [id].concat(related.map((a) => a.id), sessions.map((a) => a.id), derived.map((a) => a.id), pinning.map((a) => a.id));
}

/**
 * Release each of `aliases` that no live access of `user` still carries.
 * An alias may be held by several rows: a pseudonymous OAuth grant and every
 * session minted under it carry the same one. It routes to the account until
 * its LAST holder is gone: deleting one session keeps it (the grant and the
 * other sessions still use it), deleting the grant with its sessions releases
 * it, exactly once. Live = not deleted (head rows only); an expired access
 * still holds its alias until it is deleted. Generic: an alias minted for a
 * single access is released with it, as before.
 */
async function releaseAliasesIfUnused (user: DeletionUser, aliases: string[]): Promise<void> {
  const candidates = [...new Set(aliases.filter((a) => typeof a === 'string' && a.length > 0))];
  if (candidates.length === 0) return;
  const storageLayer = await getStorageLayer();
  const live = await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(user, {}, dbFindOptions, cb)) as AccessRow[];
  const held = new Set((live ?? []).map((a) => a.alias).filter((a): a is string => typeof a === 'string'));
  const usersRepository = await getUsersRepository();
  for (const alias of candidates) {
    if (held.has(alias)) continue;
    await usersRepository.releaseAlias(alias, user.id);
  }
}

type DeletionOutcome = {
  // False when no such live access exists (nothing was done).
  deleted: boolean;
  accessToDelete: AccessRow | null;
  // The accesses deleted with it (the final pass included).
  relatedAccessesToDelete: AccessRow[];
  relatedDeletions: Array<{ id: string }>;
};

/**
 * Delete the access `params.id` of `user` and what it manages.
 * `accessToDelete` / `relatedAccessesToDelete` are passed by the route (which
 * read them to answer and to check permissions); a plugin passes the id only.
 * `keepAddressAliases`: the address aliases the deleted accesses carried stay
 * the owner's, unheld, instead of being released (the lazy repair of an OAuth
 * grant that expired or predates its client's revoke: the next consent at that
 * address adopts it again). Every other deletion releases them.
 */
async function deleteAccessChain (user: DeletionUser, params: {
  id: string;
  accessToDelete?: AccessRow | null;
  relatedAccessesToDelete?: AccessRow[] | null;
  keepAddressAliases?: boolean;
  /** Told the ids as soon as their rows are deleted (a later side effect may still fail). */
  onDeleted?: (ids: string[]) => void;
}): Promise<DeletionOutcome> {
  const storageLayer = await getStorageLayer();
  const accessesRepository = storageLayer.accesses;
  const webhooksRepository = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);

  let accessToDelete: AccessRow | null = params.accessToDelete ?? null;
  if (accessToDelete == null) {
    accessToDelete = await fromCallback((cb: NodeCallback) => accessesRepository.findOne(user, { id: params.id }, dbFindOptions, cb)) as AccessRow | null;
  }
  if (accessToDelete == null) {
    return { deleted: false, accessToDelete: null, relatedAccessesToDelete: [], relatedDeletions: [] };
  }
  // Deleting a personal access does NOT delete the app/shared accesses it
  // created (the user keeps the apps they granted while logged in). Only
  // app/shared deletes cascade to descendants, matched on the access id
  // inside `createdBy` (an access created under a caller id is recorded as
  // `<id> <callerId>`).
  let related: AccessRow[] = params.relatedAccessesToDelete ?? [];
  const grantBaseId = parseAccessRef(params.id).base;
  let sessionIds: string[] = [];
  let derivedIds: string[] = [];
  if (accessToDelete.type !== 'personal') {
    const all = await fromCallback((cb: NodeCallback) => accessesRepository.find(user, {}, dbFindOptions, cb)) as AccessRow[];
    if (params.relatedAccessesToDelete == null) related = managedAccessesOf(all, params.id, timestamp.now());
    const sessions = sessionsOfGrant(all, grantBaseId, timestamp.now(), related);
    // The sessions obtained by exchanging a shared access deleted with this
    // one (an app's managed accesses) end with it, and their derived ones.
    const exchanged = exchangeSessionsOf(all, related.concat(sessions), related.concat(sessions));
    sessionIds = sessions.filter((a) => isSessionOfGrant(a, grantBaseId)).map((a) => a.id).concat(exchanged.map((a) => a.id));
    related = related.concat(sessions, exchanged);
    // The derived sessions (token exchange) of the access itself (a session)
    // and of the grant's sessions.
    const derived = derivedOfSessions(all, [grantBaseId].concat(sessionIds), timestamp.now(), related);
    derivedIds = derived.filter((a) => isDerivedOf(a, grantBaseId) || sessionIds.some((id) => isDerivedOf(a, id))).map((a) => a.id);
    related = related.concat(derived);
    related = related.concat(expiredAliasHolders(all, [{ ...accessToDelete, id: grantBaseId }].concat(related), timestamp.now()));
  }
  let idsToDelete: Array<{ id: string }> = [{ id: params.id }].concat(related.map((a) => ({ id: a.id })));

  // Cache invalidation is deferred until AFTER the delete commits (below):
  // busting before the write let a concurrent auth re-cache the row
  // mid-delete and keep resolving a deleted token. Collect the {id, token} to
  // unset from the authoritative rows fetched in the loop below.
  const logicsToUnset: Array<{ id: string; token: string }> = [];
  // Any aliases carried by the accesses being deleted, so their platform
  // reservation + routing entries can be released afterwards. The same pass
  // captures the authoritative access rows (still live here) so the
  // breach-scope reverse-index can be tombstoned after deletion.
  const aliasesToRelease: string[] = [];
  const rowsToTombstone: IndexAccessInput[] = [];
  const rowsToScrub: AccessRow[] = [];
  // The tokens of the OAuth sessions deleted here: their refresh chains end.
  const sessionTokens: string[] = [];
  for (const idToDelete of idsToDelete) {
    const access = await fromCallback((cb: NodeCallback) => accessesRepository.findOne(user, { id: idToDelete.id }, dbFindOptions, cb)) as AccessRow | null;
    if (access != null && isOAuthSession(access) && typeof access.token === 'string') sessionTokens.push(access.token);
    if (access != null && typeof access.alias === 'string') { aliasesToRelease.push(access.alias); }
    if (access != null) { rowsToTombstone.push(access as IndexAccessInput); } else if (idToDelete.id != null) { rowsToTombstone.push({ id: idToDelete.id }); }
    if (access != null) rowsToScrub.push(access);
    if (access != null && typeof access.id === 'string' && typeof access.token === 'string') {
      logicsToUnset.push({ id: access.id, token: access.token });
    } else {
      const cached = cache.getAccessLogicForId(user.id, idToDelete.id);
      if (cached != null) { logicsToUnset.push({ id: cached.id, token: cached.token }); }
    }
  }
  // Cascade webhook deletion BEFORE access deletion. On partial failure, the
  // access still exists so a retry re-runs the cascade.
  for (const idToDelete of idsToDelete) {
    // The repository reads the webhooks OF this access (a non-personal view).
    const hooks = await webhooksRepository.get(user, { id: idToDelete.id, isPersonal: () => false, isApp: () => false });
    await webhooksRepository.deleteByAccess(user, idToDelete.id);
    // Stop the running copies (they would otherwise stay registered until a restart).
    for (const hook of hooks) {
      pubsub.webhooks.emit(WEBHOOKS_DELETE, { username: user.username, webhook: { id: hook.id } });
    }
  }
  let deleteErr: unknown = null;
  try {
    await fromCallback((cb: NodeCallback) => { accessesRepository.delete(user, { $or: idsToDelete }, cb); });
  } catch (err) {
    deleteErr = err;
  }
  // Bust the cache AFTER the delete attempt (unconditionally, including an
  // ambiguous failure where the row may have been removed): a concurrent auth
  // that re-cached the row during the delete window must not keep resolving a
  // deleted token. unsetAccessLogic bumps the epoch and broadcasts to sibling
  // workers even when nothing is cached locally.
  for (const logic of logicsToUnset) {
    cache.unsetAccessLogic(user.id, logic);
  }
  if (deleteErr != null) throw deleteErr;
  params.onDeleted?.(idsToDelete.map((d) => d.id));
  for (const row of rowsToScrub) await scrubOrWarn(accessesRepository as unknown as ScrubRepository, user, row);
  // An access created through the deleted one (or through a deleted session
  // of it, or a session a refresh minted under it) between the find above and
  // the delete (or by a request that authenticated before the cache bust)
  // would survive it unmanaged. The deleted accesses can create nothing any
  // more, so one more pass is final. Reported like the others.
  if (accessToDelete.type !== 'personal') {
    const all = await fromCallback((cb: NodeCallback) => accessesRepository.find(user, {}, dbFindOptions, cb)) as AccessRow[];
    const now = timestamp.now();
    const deletedIds = new Set(idsToDelete.map((d) => d.id));
    const late = all.filter((a) => typeof a.id === 'string' && !deletedIds.has(a.id) &&
      !(a.expires != null && now > a.expires) &&
      (isManagedBy(a, params.id) || isBoundToGrant(a, grantBaseId) || sessionIds.some((id) => isManagedBy(a, id)) ||
        // a derived session minted meanwhile, or an access a deleted derived session created meanwhile
        isDerivedOf(a, grantBaseId) || sessionIds.some((id) => isDerivedOf(a, id)) || derivedIds.some((id) => isManagedBy(a, id))));
    if (late.length > 0) {
      await fromCallback((cb: NodeCallback) => { accessesRepository.delete(user, { $or: late.map((a) => ({ id: a.id })) }, cb); });
      params.onDeleted?.(late.map((a) => a.id));
      for (const a of late) {
        if (typeof a.id === 'string' && typeof a.token === 'string') cache.unsetAccessLogic(user.id, { id: a.id, token: a.token });
        if (isOAuthSession(a) && typeof a.token === 'string') sessionTokens.push(a.token);
        if (typeof a.alias === 'string') aliasesToRelease.push(a.alias);
        rowsToTombstone.push(a as IndexAccessInput);
        await scrubOrWarn(accessesRepository as unknown as ScrubRepository, user, a);
      }
      related = related.concat(late);
      idsToDelete = idsToDelete.concat(late.map((a) => ({ id: a.id })));
    }
  }
  for (const token of sessionTokens) await endRefreshChainOf(token);
  await releaseAliasesIfUnused(user, params.keepAddressAliases === true
    ? aliasesToRelease.filter((a) => !isAddressAliasShape(a))
    : aliasesToRelease);
  // Tombstone every deleted (base + cascaded) access in the breach-scope
  // reverse-index: the row is retained with a `deleted` timestamp so a breach
  // scoped after revocation still resolves the accessId. Non-fatal.
  await tombstoneAccessesNonFatal(user.username, rowsToTombstone, timestamp.now());
  sweepReachPrincipals(user, rowsToScrub.concat(related.filter((a) => !rowsToScrub.some((r) => r.id === a.id))));
  // A platform access (and what it manages) is invisible to the account's
  // other accesses: no change signal tells them one was deleted.
  if (!isPlatformAccess(accessToDelete as never)) {
    pubsub.notifications.emit(user.username, USERNAME_BASED_ACCESSES_CHANGED);
    notifyScopedAccessChange(user.username, { id: params.id }, 'delete');
  }
  return {
    deleted: true,
    accessToDelete,
    relatedAccessesToDelete: related,
    relatedDeletions: related.map((a) => ({ id: a.id })),
  };
}

/**
 * A relationship reach principal ends with its access or its consent grant
 * (cmc/src/reachSweep.ts): the children it obtained on accepting accounts are
 * deleted through their relationships, whichever path deleted it (the OAuth
 * routes, an operator revoke, a plugin teardown, accesses.delete, whose own
 * post-hook does the same: a second delete of a child answers 404, taken as
 * done). Only rows that may be a principal are concerned: an OAuth consent
 * grant, or an access holding `relationshipReach: allowed`. Fire and forget:
 * a child lives two hours at most and a failed delete is retried by the
 * periodic pass.
 */
function sweepReachPrincipals (user: DeletionUser, rows: AccessRow[]): void {
  const principals: string[] = [];
  for (const row of rows) {
    if (typeof row?.id !== 'string' || row.type === 'personal') continue;
    const oauth = (row.clientData as { oauth?: { grantOf?: unknown } } | null | undefined)?.oauth;
    const isGrant = oauth?.grantOf != null;
    const holdsReach = (row.permissions as Array<{ feature?: unknown; setting?: unknown }> | undefined ?? [])
      .some((p) => p?.feature === 'relationshipReach' && p.setting === 'allowed');
    if (!isGrant && !holdsReach) continue;
    const base = parseAccessRef(row.id).base;
    principals.push('access:' + base, 'grant:' + base);
  }
  if (principals.length === 0) return;
  const sweepAll = async (): Promise<void> => {
    const { buildMemberSweep } = await import('./cmcMemberSweep.ts');
    const sweep = await buildMemberSweep();
    for (const principal of principals) await sweep.sweepReachPrincipal(user.id, principal);
  };
  sweepAll().catch((err: unknown) => {
    getLogger('accesses').warn('The reach children of a deleted access could not be swept (they end at their expiry)', { error: String((err as Error)?.message ?? err) });
  });
}

export { deleteAccessChain, accessChainIds, notifyScopedAccessChange, releaseAliasesIfUnused };
export type { DeletionOutcome, DeletionUser };
