/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth sessions under a consent grant: what a session may still use, and
 * the re-cut of the live sessions when the grant changes.
 *
 * A session access names its grant (`clientData.oauth.dataGrantId`) and
 * carries its chain's consent (`clientData.oauth.chain`). Invariant: a live
 * session equals what a refresh of its chain would mint now,
 * `effectiveSessionPermissions(grant, chain)`. When the grant's permissions
 * change (a re-consent, the owner editing it, a CMC scope update), each live
 * session is brought to that at once, instead of at its next refresh: the
 * row is rewritten storage-direct (it is ephemeral: the grant is the consent
 * record), narrowing it or widening it back, never beyond its chain's consent
 * nor beyond the grant; its token leaves every worker's access cache, and the
 * change is notified. A session left with no reach is deleted with what it
 * created; its chain's next refresh is then refused (`invalid_grant`) unless
 * the owner has widened the grant again before it. Refresh rows keep their
 * chain's permissions.
 *
 * The accesses a session created (shared accesses, stamped with the grant at
 * their creation, or, created before the stamp existed, naming a session of
 * the grant as creator) belong to the grant too: after the sessions, each
 * live one is brought within the grant as it now stands. They only ever
 * narrow (their row is their consent: they have no chain to widen back to); one
 * left with no reach is deleted; one that still reaches something keeps
 * working at the narrower reach. A session deleted for lack of reach takes
 * what it created with it (deleting a session deletes what it manages), even
 * an access the grant would still reach. The unstamped ones are found through
 * their creator's row, which a retired or expired session keeps (it is
 * deleted, not purged, with the grant): a purge of expired accesses must stamp
 * them first.
 *
 * With `managed`, the accesses the grant itself created (a counterparty's,
 * with the consent grant's own token; a group member's access among them) are
 * narrowed the same way, as a new version of each.
 *
 * A session obtained by exchanging a shared access (token exchange of a
 * shared access, `clientData.oauth.accessExchange`) names that access as its
 * grant but is never re-cut: a change of the access's permissions or expiry
 * deletes it (`deleteAccessExchangeSessionsOf`), here and when the access is
 * narrowed as a managed one; so is a resource server's copy of such a
 * session, which names the same access without the mark.
 *
 * Every rewritten row (session or created access) also has the scopes of its
 * webhooks resolved again, as `accesses.update` does. A row that fails is
 * logged and skipped; the others are still brought within the grant.
 *
 * Known window: a refresh that read the grant before an owner edit and
 * inserts its session after the re-cut listed the sessions mints one at the
 * old reach, until its next refresh or its expiry (`oauth:accessTokenTTL`);
 * an access that session creates meanwhile is created at the old reach and
 * lives at most until the session's expiry (a created access never outlives
 * its creator's expiry).
 */

import cache from 'cache';
import timestamp from 'unix-timestamp';
import { fromCallback } from 'utils';
import { pubsub, USERNAME_BASED_ACCESSES_CHANGED } from 'messages';
import { getStorageLayer } from 'storage';
import { getLogger } from '@pryv/boiler';
import WebhooksRepository from 'business/src/webhooks/repository.ts';
import { rescopeWebhooksOfAccess } from './webhookScopes.ts';
import AccessLogic from 'business/src/accesses/AccessLogic.ts';
import { mergeStreamPermissions, INHERITED_RESTRICTION_FEATURES } from 'business/src/accesses/permissionSet.ts';
import { parseAccessRef, managingAccessBase, managedAccessesOf } from 'business/src/accesses/refs.ts';
import { notifyScopedAccessChange } from './accessDeletion.ts';
import { deleteAccessChainRecorded, recordAccessWrite } from './accessWriteAudit.ts';
import type { AccessWrite } from './accessWriteAudit.ts';
import { withSessionSelfRevoke, samePermissionKeys } from '../../routes/oauth2/types.ts';
import { reindexAccessNonFatal } from 'platform/src/accessIndex.ts';
import { canonicalStreamId } from 'mall/src/helpers/storeDataUtils.ts';

type PermissionEntry = Record<string, unknown>;
type SessionUser = { id: string; username: string };
type AccessRow = {
  id: string;
  type?: string;
  token?: string;
  createdBy?: string;
  serial?: number | null;
  expires?: number | null;
  permissions?: PermissionEntry[];
  clientData?: { oauth?: { dataGrantId?: unknown; chain?: unknown; accessExchange?: unknown; exchange?: { subjectAccessId?: unknown } | null } } | null;
};
type NodeCallback = (err: Error | null, result?: unknown) => void;

const dbFindOptions = { projection: { calls: 0, deleted: 0 } };

/**
 * What a session of `grant` may use, given its chain's permissions: the two
 * met stream by stream (a stream narrowed on the grant is narrowed on the
 * session, the grant's forbidden features reach it), then completed with the
 * stream tree, as accesses.create does for a child access: a narrower entry
 * of the grant (an exclusion mask, a carve-out the owner added below a stream
 * the session keeps) and a narrower entry of the chain's own consent (a child
 * the grant no longer lists, under a broader parent) are appended at their
 * narrower level. Both passes only narrow and skip the streams the meet
 * already holds, so their order does not matter. The grant's forced streams
 * reach the session too (`withForcedStreams`). `hasReach` is false when no
 * stream is left above `none` (a mask alone is no reach); the tree passes are
 * then skipped (they never create reach).
 */
export async function effectiveSessionPermissions (
  userId: string, grant: { permissions?: PermissionEntry[] } & Record<string, unknown>, chainPermissions: PermissionEntry[]
): Promise<{ permissions: PermissionEntry[]; hasReach: boolean }> {
  const effective = withForcedStreams(withoutUnheldRelationshipReach(
    mergeStreamPermissions(chainPermissions, grant.permissions ?? [], 'meet').permissions as unknown as PermissionEntry[], grant.permissions ?? []),
  grant.permissions ?? []);
  const hasReach = effective.some((p) => typeof p.streamId === 'string' && p.level !== 'none');
  if (!hasReach) return { permissions: effective, hasReach };
  await new AccessLogic(userId, grant).inheritCarveOuts({ permissions: effective as never });
  await new AccessLogic(userId, { id: 'oauth-refresh-chain', type: 'app', permissions: chainPermissions })
    .inheritCarveOuts({ permissions: effective as never });
  return { permissions: effective, hasReach };
}

/**
 * What an access a session of `grant` created may still use under the grant
 * as it now stands: its own permissions met with the grant's, stream by
 * stream, where the grant's level on a stream the child names is the level
 * the grant reaches it with through the stream tree (a child may name a
 * stream below one the grant lists), then completed with the grant's
 * narrower entries below the streams it keeps (the tree pass of
 * `effectiveSessionPermissions`). Features: the restrictions a creator hands
 * down (`INHERITED_RESTRICTION_FEATURES`) reach the child when the grant
 * forbids them; its other feature entries are its own and kept. Forced
 * streams: the child's own are kept and the grant's added
 * (`withForcedStreams`). Never wider than the child: a grant widened since
 * leaves it as it is.
 */
export async function effectiveChildPermissions (
  userId: string, grant: { permissions?: PermissionEntry[] } & Record<string, unknown>, childPermissions: PermissionEntry[],
  loadedGrantLogic?: InstanceType<typeof AccessLogic>
): Promise<{ permissions: PermissionEntry[]; hasReach: boolean }> {
  const grantPermissions = grant.permissions ?? [];
  const grantLogic = loadedGrantLogic ?? await loadGrantLogic(userId, grant);
  // The grant's reach at each stream the child names (its own entry, or the
  // one it reaches the stream with through the tree), as an entry the meet
  // compares; none: the child's entry is left out (a `none` mask is kept).
  const reach: PermissionEntry[] = [];
  for (const p of childPermissions) {
    if (typeof p.streamId !== 'string') continue;
    const id = canonicalStreamId(p.streamId);
    const level = await grantLogic._getStreamPermissionLevel(id);
    if (typeof level === 'string') reach.push({ streamId: id, level });
  }
  // Features: each the child holds is met with itself (kept as it is), plus
  // the grant's forbidden restrictions (a forbid always wins in the meet).
  const ownFeatures = childPermissions.filter((p) => typeof p.feature === 'string');
  const restrictions = grantPermissions.filter((p) => typeof p.feature === 'string' && p.setting === 'forbidden' &&
    INHERITED_RESTRICTION_FEATURES.includes(p.feature as string));
  const against = reach.concat(ownFeatures, restrictions);
  // The meet leaves out every `forcedStreams` entry (it has no setting): the
  // child's own come back (their streams), the grant's are added.
  const effective = withForcedStreams(withoutUnheldRelationshipReach(
    mergeStreamPermissions(childPermissions, against, 'meet').permissions as unknown as PermissionEntry[], grantPermissions),
  childPermissions, grantPermissions);
  const hasReach = effective.some((p) => typeof p.streamId === 'string' && p.level !== 'none');
  if (!hasReach) return { permissions: effective, hasReach };
  await grantLogic.inheritCarveOuts({ permissions: effective as never });
  return { permissions: effective, hasReach };
}

/**
 * `permissions` without a `relationshipReach: allowed` entry when the grant
 * does not hold it allowed: the one default-deny feature never outlives its
 * grant's (the other feature entries of a session or a created access are
 * kept as they are).
 */
function withoutUnheldRelationshipReach (permissions: PermissionEntry[], grantPermissions: PermissionEntry[]): PermissionEntry[] {
  const held = grantPermissions.some((p) => p.feature === 'relationshipReach' && p.setting === 'allowed');
  if (held) return permissions;
  return permissions.filter((p) => !(p.feature === 'relationshipReach' && p.setting === 'allowed'));
}

/**
 * `permissions` with the `forcedStreams` entries of each of `sources` added,
 * in order: each as a new `{ feature: 'forcedStreams', streams }` entry of the
 * stream ids it forces that `permissions` does not force yet (none: not
 * added). Nothing else of a source entry is copied (a stored row holding
 * another field next to its streams hands down its streams only). Forced
 * streams only narrow (an event is read only when it sits in every one of
 * them), so what a source forces is never shed: a v1-migrated access keeps
 * them through a meet, which leaves them out (they carry no setting), and a
 * grant's reach whatever is met with it. Returns a new array.
 */
export function withForcedStreams (permissions: PermissionEntry[], ...sources: PermissionEntry[][]): PermissionEntry[] {
  const out = permissions.slice();
  const held = new Set<string>();
  for (const p of out) addForced(p);
  for (const source of sources) {
    for (const entry of Array.isArray(source) ? source : []) {
      if (entry?.feature !== 'forcedStreams' || !Array.isArray(entry.streams)) continue;
      const streams = (entry.streams as unknown[]).filter((s): s is string => typeof s === 'string');
      const missing = streams.filter((s, i) => !held.has(s) && streams.indexOf(s) === i);
      if (missing.length === 0) continue;
      const added = { feature: 'forcedStreams', streams: missing };
      out.push(added);
      addForced(added);
    }
  }
  return out;

  function addForced (p: PermissionEntry): void {
    if (p?.feature !== 'forcedStreams' || !Array.isArray(p.streams)) return;
    for (const s of p.streams) if (typeof s === 'string') held.add(s);
  }
}

/** The reach children of `row`'s principal it no longer covers once its permissions are `permissions`, deleted. Never throws. */
async function sweepReachOfRewrite (user: SessionUser, row: AccessRow, permissions: PermissionEntry[], logger: ReturnType<typeof getLogger>): Promise<void> {
  const held = (row.permissions ?? []).some((p) => p?.feature === 'relationshipReach' && p.setting === 'allowed');
  if (!held) return;
  try {
    const { sweepReachPrincipalOfChange } = await import('cmc/src/accessesUpdateHook.ts');
    const { buildMemberSweep } = await import('./cmcMemberSweep.ts');
    const sweep = await buildMemberSweep();
    await sweepReachPrincipalOfChange((userId, principal, keepScope) => sweep.sweepReachPrincipal(userId, principal, keepScope),
      user.id, row as unknown as Parameters<typeof sweepReachPrincipalOfChange>[2], { ...row, permissions } as unknown as Parameters<typeof sweepReachPrincipalOfChange>[3],
      logger);
  } catch (err) {
    logger.warn(`the reach children of access ${row.id} not swept after its narrowing (they end at their expiry): ${(err as Error).message}`);
  }
}

/** The grant as an access, its permissions loaded: one per reconcile, shared by its created accesses. */
async function loadGrantLogic (userId: string, grant: { permissions?: PermissionEntry[] } & Record<string, unknown>): Promise<InstanceType<typeof AccessLogic>> {
  const logic = new AccessLogic(userId, { ...grant, permissions: grant.permissions ?? [] });
  await logic.loadPermissions();
  return logic;
}

/**
 * The live accesses the sessions of the grant `grantBaseId` created, out of
 * `all`: stamped with the grant, or (created before the stamp existed) naming
 * a session of the grant, expired or not, as creator. Sessions themselves
 * excluded.
 */
function childrenOfGrant (all: AccessRow[], grantBaseId: string, now: number): AccessRow[] {
  const sessionIds = new Set(all.filter((a) => a?.type === 'app' && a.clientData?.oauth?.dataGrantId === grantBaseId).map((a) => a.id));
  return all.filter((a) => {
    if (a == null || a.type === 'app' || a.type === 'personal' || sessionIds.has(a.id)) return false;
    if (a.expires != null && now > a.expires) return false;
    const stamp = a.clientData?.oauth?.dataGrantId;
    if (stamp != null) return stamp === grantBaseId;
    if (typeof a.createdBy !== 'string' || a.createdBy === 'system') return false;
    try {
      return sessionIds.has(managingAccessBase(a.createdBy));
    } catch {
      return false;
    }
  });
}

/**
 * A session obtained by exchanging the shared access `accessBaseId` (token
 * exchange of a shared access): bound to the access through `dataGrantId`,
 * marked `accessExchange`.
 */
function isAccessExchangeSessionOf (access: AccessRow, accessBaseId: string): boolean {
  const oauth = access?.clientData?.oauth;
  return access?.type === 'app' && oauth?.dataGrantId === accessBaseId && oauth?.accessExchange === true;
}

/**
 * A resource server's copy of a session of `accessBaseId` (a derived session:
 * `clientData.oauth.exchange.subjectAccessId`, written by the OAuth routes
 * only) whose subject is a session obtained by exchanging that access, or is
 * no longer listed in `all`. Such a copy follows its subject and ends with it:
 * it is deleted, never re-cut as an ordinary session of the access (that would
 * meet it with the access alone, leaving out what its subject was limited by
 * at the exchange, such as the managing access's forced streams).
 */
function isCopyOfExchangeSession (access: AccessRow, accessBaseId: string, all: AccessRow[]): boolean {
  const oauth = access?.clientData?.oauth;
  const subjectId = oauth?.exchange?.subjectAccessId;
  if (access?.type !== 'app' || oauth?.dataGrantId !== accessBaseId || typeof subjectId !== 'string') return false;
  const subject = all.find((a) => a?.id === subjectId);
  return subject == null || isAccessExchangeSessionOf(subject, accessBaseId);
}

const SUBJECT_ACCESS_CHANGED = { source: 'oauth2', cause: 'subject-access-changed' } as const;

/**
 * Delete the sessions obtained by exchanging the shared access `accessId`
 * (expired ones included), with what goes with a session (its derived
 * sessions, its index row). Run when the access's permissions or expiry
 * change: such a session is not re-cut (its permissions may name streams
 * below the access's own, which a stream-by-stream meet would drop), it ends,
 * and its client exchanges again for a session cut to the access as it now
 * stands. Resolves to the number deleted; a row that fails is logged.
 */
export async function deleteAccessExchangeSessionsOf (user: SessionUser, accessId: string, rows?: AccessRow[]): Promise<number> {
  const storageLayer = await getStorageLayer();
  const base = parseAccessRef(accessId).base;
  const all = (rows ?? await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(user, {}, dbFindOptions, cb)) as AccessRow[]) ?? [];
  let deleted = 0;
  // The sessions first (deleting one deletes its copies), then a copy left
  // without its subject.
  const ending = all.filter((a) => isAccessExchangeSessionOf(a, base))
    .concat(all.filter((a) => isCopyOfExchangeSession(a, base, all)));
  for (const session of ending) {
    try {
      const outcome = await deleteAccessChainRecorded(user, { id: session.id }, SUBJECT_ACCESS_CHANGED);
      if (outcome.deleted) deleted++;
    } catch (err) {
      getLogger('accesses:oauth-reconcile').error(`session ${session.id} of the shared access ${base} not deleted after the access changed: ${(err as Error).message}`);
    }
  }
  return deleted;
}

/**
 * Delete every session obtained by exchanging a shared access of the account
 * (expired ones included), then the resource servers' copies of them left
 * without their subject. Run when a stream of the account is moved, or
 * deleted for good (`cause: 'stream-deleted'`: its id may then be created
 * again under another parent): such a session may name a stream below the
 * access's own, and a move can take that stream out of the access (or put
 * another under a session's stream) with no change of the access itself. Its
 * client exchanges again for a session cut on the tree as it now stands.
 * Resolves to the number deleted and the ids that could not be (each logged).
 */
export async function deleteAccessExchangeSessionsOfAccount (user: SessionUser, cause: 'stream-moved' | 'stream-deleted' = 'stream-moved'): Promise<{ deleted: number; failed: string[] }> {
  const recorded = { source: 'oauth2', cause } as const;
  const storageLayer = await getStorageLayer();
  const all = (await fromCallback((cb: NodeCallback) => storageLayer.accesses.find(user, {}, dbFindOptions, cb)) as AccessRow[]) ?? [];
  const isExchangeSession = (a: AccessRow) => a?.type === 'app' && a.clientData?.oauth?.accessExchange === true;
  const sharedBases = new Set(all.filter((a) => a?.type === 'shared').map((a) => parseAccessRef(a.id).base));
  const sessions = all.filter(isExchangeSession);
  // A copy whose subject is one of these sessions, or whose subject is gone
  // and which was cut from a shared access.
  const copies = all.filter((a) => {
    if (isExchangeSession(a)) return false;
    const base = a?.clientData?.oauth?.dataGrantId;
    if (typeof base !== 'string' || !isCopyOfExchangeSession(a, base, all)) return false;
    const subject = all.find((s) => s?.id === a.clientData?.oauth?.exchange?.subjectAccessId);
    return subject != null || sharedBases.has(base);
  });
  let deleted = 0;
  const failed: string[] = [];
  for (const session of sessions.concat(copies)) {
    try {
      const outcome = await deleteAccessChainRecorded(user, { id: session.id }, recorded);
      if (outcome.deleted) deleted++;
    } catch (err) {
      // A copy already gone with its subject.
      if ((err as { id?: unknown })?.id === 'unknown-resource') continue;
      failed.push(session.id);
      getLogger('accesses:oauth-reconcile').error(`session ${session.id} obtained by exchanging a shared access not deleted after a stream ${cause === 'stream-moved' ? 'move' : 'deletion'}: ${(err as Error).message}`);
    }
  }
  return { deleted, failed };
}

// The repository's `find` returns live head rows only (it adds `deleted:
// null` and `headId: null` to every query), so a soft-deleted row never
// reaches here; `deleted` is not even projected.
function isLiveSessionOf (access: AccessRow, grantBaseId: string, now: number): boolean {
  return access?.type === 'app' && access.clientData?.oauth?.dataGrantId === grantBaseId &&
    !(access.expires != null && now > access.expires);
}

/**
 * Bring every live session of the grant `grantId` to what the grant covers
 * now, then the accesses they created (and, with `managed`, the shared
 * accesses the grant created). Resolves to the counts of rows rewritten and
 * deleted (all of them), and the ids of the created or managed accesses left
 * as they were (`failed`; a session that fails is only logged).
 */
export async function reconcileSessionsOfGrant (user: SessionUser, grantId: string, opts: { managed?: boolean; source?: AccessWrite['source'] } = {}): Promise<{ updated: number; deleted: number; failed: string[] }> {
  const storageLayer = await getStorageLayer();
  const accessesRepository = storageLayer.accesses;
  const base = parseAccessRef(grantId).base;
  const grant = await fromCallback((cb: NodeCallback) =>
    accessesRepository.findOne(user, { id: base }, dbFindOptions, cb)) as AccessRow | null;
  if (grant == null) return { updated: 0, deleted: 0, failed: [] };
  const now = timestamp.now();
  const all = await fromCallback((cb: NodeCallback) => accessesRepository.find(user, {}, dbFindOptions, cb)) as AccessRow[];
  const sessions = (all ?? []).filter((a) => isLiveSessionOf(a, base, now));
  let updated = 0;
  let deleted = 0;
  // The created accesses left as they were: they have no refresh to repair them.
  const failed: string[] = [];
  const logger = getLogger('accesses:oauth-reconcile');
  const GRANT_CHANGED = { source: 'oauth2', cause: 'grant-changed', grantId: base } as const;
  const webhooksRepository = new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses);
  // A rewritten row: cache bust, scoped notification, index, and the scopes
  // of its webhooks resolved again against the narrower permissions.
  async function afterRewrite (row: AccessRow, permissions: PermissionEntry[], modified: number, write: AccessWrite = GRANT_CHANGED): Promise<void> {
    if (typeof row.token === 'string') cache.unsetAccessLogic(user.id, { id: row.id, token: row.token });
    notifyScopedAccessChange(user.username, { id: row.id, type: row.type, permissions: permissions as Array<{ streamId?: string }> }, 'update');
    await reindexAccessNonFatal(user.username, { id: row.id, type: row.type, expires: row.expires, modified });
    try {
      await rescopeWebhooksOfAccess({ name: 'http' }, user, { id: row.id, token: row.token }, webhooksRepository, storageLayer);
    } catch (err) {
      logger.error(`webhooks of access ${row.id} not re-scoped after the change of its grant ${base}: ${(err as Error).message}`);
    }
    await recordAccessWrite(user.id, 'accesses.changed', { ...write, access: row, changed: ['permissions'] });
    // Written storage-direct, so the update post-hook does not run: a row
    // that lost relationshipReach or an anchor has its reach children swept
    // here (an access a grant created is its own principal).
    await sweepReachOfRewrite(user, row, permissions, logger);
  }
  let sessionDeleted = false;
  for (const session of sessions) {
    try {
      // A session obtained by exchanging this (shared) access, or a resource
      // server's copy of one, ends rather than being re-cut (see
      // deleteAccessExchangeSessionsOf).
      if (isAccessExchangeSessionOf(session, base) || isCopyOfExchangeSession(session, base, all ?? [])) {
        if ((await deleteAccessChainRecorded(user, { id: session.id }, SUBJECT_ACCESS_CHANGED)).deleted) deleted++;
        sessionDeleted = true;
        continue;
      }
      // The row's own permissions carry the session's selfRevoke override.
      const current = (session.permissions ?? []).filter((p) => p?.feature !== 'selfRevoke');
      // The chain's consent; a row minted before it was recorded falls back to
      // the row (it expires within the access TTL; its next refresh records it).
      const recorded = session.clientData?.oauth?.chain;
      const chain = Array.isArray(recorded) ? recorded as PermissionEntry[] : current;
      const eff = await effectiveSessionPermissions(user.id, grant as AccessRow & Record<string, unknown>, chain);
      if (!eff.hasReach) {
        await deleteAccessChainRecorded(user, { id: session.id }, GRANT_CHANGED);
        deleted++;
        sessionDeleted = true;
        continue;
      }
      if (samePermissionKeys(current, eff.permissions.filter((p) => p.feature !== 'selfRevoke'))) continue;
      const permissions = withSessionSelfRevoke(eff.permissions);
      const modified = timestamp.now();
      await fromCallback((cb: NodeCallback) =>
        accessesRepository.updateOne(user, { id: session.id }, { permissions, modified }, cb));
      await afterRewrite({ ...session, type: 'app' }, permissions, modified);
      updated++;
    } catch (err) {
      // Its next refresh re-cuts it.
      logger.error(`OAuth session ${session.id} not re-cut after the change of its grant ${base}: ${(err as Error).message}`);
    }
  }
  // Then what the sessions created (listed again only when a session was
  // deleted above: it took its own with it). One grant view for all of them.
  const remaining = sessionDeleted
    ? await fromCallback((cb: NodeCallback) => accessesRepository.find(user, {}, dbFindOptions, cb)) as AccessRow[]
    : all;
  const children = childrenOfGrant(remaining ?? [], base, timestamp.now());
  // A personal access manages nothing this way: what it creates is the owner's.
  const managed = opts.managed === true && grant.type !== 'personal'
    ? managedAccessesOf((remaining ?? []) as Array<AccessRow & { createdBy?: unknown }>, base, timestamp.now()).filter((a) => a.type === 'shared' && !children.some((c) => c.id === a.id))
    : [];
  const grantLogic = children.length + managed.length > 0 ? await loadGrantLogic(user.id, grant as AccessRow & Record<string, unknown>) : undefined;
  for (const child of children) {
    try {
      const current = child.permissions ?? [];
      const eff = await effectiveChildPermissions(user.id, grant as AccessRow & Record<string, unknown>, current, grantLogic);
      if (!eff.hasReach) {
        await deleteAccessChainRecorded(user, { id: child.id }, GRANT_CHANGED);
        deleted++;
        continue;
      }
      if (samePermissionKeys(current, eff.permissions)) continue;
      const modified = timestamp.now();
      await fromCallback((cb: NodeCallback) =>
        accessesRepository.updateOne(user, { id: child.id }, { permissions: eff.permissions, modified }, cb));
      await afterRewrite(child, eff.permissions, modified);
      // Any session obtained by exchanging it ends (none today: such an
      // access carries the grant's stamp and is never exchanged).
      await deleteAccessExchangeSessionsOf(user, child.id);
      updated++;
    } catch (err) {
      // It has no refresh: it keeps its reach until the grant's next change
      // or its expiry (at most its creating session's).
      logger.error(`access ${child.id} created by an OAuth session not narrowed after the change of its grant ${base}: ${(err as Error).message}`);
      failed.push(child.id);
    }
  }
  for (const access of managed) {
    try {
      const outcome = await narrowManaged(access);
      if (outcome === 'deleted') deleted++;
      if (outcome === 'updated') updated++;
    } catch (err) {
      logger.error(`access ${access.id} created by the grant ${base} not narrowed after its change: ${(err as Error).message}`);
      failed.push(access.id);
    }
  }
  if (updated > 0) pubsub.notifications.emit(user.username, USERNAME_BASED_ACCESSES_CHANGED);
  return { updated, deleted, failed };

  /** One access the grant created, brought within it; its own update meanwhile is taken into account. */
  async function narrowManaged (listed: AccessRow): Promise<'same' | 'updated' | 'deleted'> {
    const write: AccessWrite = { source: opts.source ?? 'cmc', cause: 'grant-changed', grantId: base };
    let access: AccessRow | null = listed;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (access == null) return 'same';
      const current = access.permissions ?? [];
      const eff = await effectiveChildPermissions(user.id, grant as AccessRow & Record<string, unknown>, current, grantLogic);
      if (!eff.hasReach) {
        await deleteAccessChainRecorded(user, { id: access.id }, write);
        return 'deleted';
      }
      if (samePermissionKeys(current, eff.permissions)) return 'same';
      const modified = timestamp.now();
      const serial = access.serial ?? null;
      const written = await fromCallback((cb: NodeCallback) => accessesRepository.updateVersioned(user, { id: listed.id, serial }, {
        permissions: eff.permissions, modified, modifiedBy: 'system', modifiedBySerial: null, serial: (serial ?? 0) + 1
      }, cb)) as AccessRow | null;
      if (written != null) {
        await afterRewrite(access, eff.permissions, modified, write);
        // A shared access narrowed here: the sessions obtained by exchanging it end.
        await deleteAccessExchangeSessionsOf(user, listed.id);
        return 'updated';
      }
      access = await fromCallback((cb: NodeCallback) => accessesRepository.findOne(user, { id: listed.id }, dbFindOptions, cb)) as AccessRow | null;
    }
    throw new Error('updated by others at the same time');
  }
}
