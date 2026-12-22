/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import AccessLogic from './AccessLogic.ts';
import { managingAccessIdOf } from './managingAccess.ts';
import { managingAccessBase, SYSTEM_CREATED_BY } from './refs.ts';
import { INHERITED_RESTRICTION_FEATURES } from './permissionSet.ts';
import { anchorsOfPermissions, uncoveredAnchors } from './reachAnchors.ts';
import type { Permission, PermissionLevel } from '../types/public.ts';

/**
 * Read-only check of the accesses an app access created: does any of them
 * reach further than its creator? Two cases:
 *   - `exceeds-level`: a granted stream gives a capability the creator lacks
 *     there (the rules of `AccessLogic.canManageAsChild`);
 *   - `reaches-carve-out`: a broad grant covers a stream where the creator
 *     holds a narrower entry (`none`, `create-only` or a lower level) that the
 *     child does not carry.
 * Apart from those, an access whose creator holds forced streams (the
 * `forcedStreams` feature of accesses migrated from v1) that the access does
 * not carry: its event reads are not kept inside them as its creator's are
 * (children created before such streams were handed down to them); one
 * lacking a restriction its creator hands down (`webhooks`, `secretSharing`,
 * `accessCreation` forbidden); one that outlives its creator (no expiry or a
 * later one), or whose creator has expired; one holding
 * `relationshipReach: allowed` with a relationship scope anchor (an app scope
 * stream it holds at `read` or above) that its creator does not anchor itself
 * (created before that was refused at creation, or anchored by its creator
 * when it was created): it keeps that reach while `accesses.childClip` is
 * `off`, and `enforce` drops it at use time.
 *
 * The creator is the access a shared access is limited to with
 * `accesses.childClip: enforce` (`managingAccess.ts`): for an access created
 * through an OAuth session, the consent grant the session holds. `childClip`
 * counts what that setting changes: the accesses it narrows and the ones it
 * refuses.
 * Nothing is written: the creator's check runs on copies.
 */

// the fields read here; the creator row is handed whole to AccessLogic
type AccessRow = {
  id?: string;
  type?: string;
  createdBy?: unknown;
  expires?: number | null;
  clientData?: unknown;
  permissions?: Array<Record<string, unknown>>;
};

export type ScopeFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  reason: 'exceeds-level' | 'reaches-carve-out';
  // narrower creator entries the child does not carry (reaches-carve-out only)
  missingEntries: number;
};

/**
 * A live access whose creator is gone and was not personal: it is managed by
 * nothing now. `creator` says how it went: `deleted` when a deletion record
 * names it (a non-personal creator deleted through `accesses.delete` took
 * its accesses with it, so this is rare; refused with `accesses.childClip:
 * enforce`), `absent` when no row is left at all, which is what a CMC revoke
 * of an `app` consent grant left behind before such a revoke removed the
 * grant's sub-accesses too (not limited by that setting: nothing tells what
 * its creator was).
 */
export type OrphanFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  creator: 'deleted' | 'absent';
  expires: number | null;
};

/** A checked access lacking forced streams its creator holds. */
export type ForcedStreamsFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  // the creator's forced stream ids the access does not carry
  missingStreams: string[];
};

/** A checked access lacking restrictions its creator hands down. */
export type FeaturesFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  // features the creator holds `forbidden` and the access does not
  missingFeatures: string[];
};

/** A checked access that may outlive its creator, or whose creator has expired. */
export type ExpiryFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  expires: number | null;
  creatorExpires: number;
  creatorExpired: boolean;
};

/** A checked access holding `relationshipReach: allowed` on scope anchors its creator does not anchor. */
export type ReachFinding = {
  accessId: string;
  type: string;
  creatorId: string;
  // the access's app scope anchors its creator's own anchors do not cover
  uncoveredAnchors: string[];
};

export type ScopeAuditResult = {
  checked: number; // accesses created by a non-personal access
  creatorGone: number; // created by a non-personal access that is deleted or unknown
  findings: ScopeFinding[];
  orphans: OrphanFinding[]; // one per access counted in `creatorGone`
  forcedStreams: ForcedStreamsFinding[];
  features: FeaturesFinding[];
  expiry: ExpiryFinding[];
  reach: ReachFinding[];
  // what `accesses.childClip: enforce` changes: accesses it narrows (reach,
  // restrictions or lifetime) and accesses it refuses, each counted once; and
  // the live sessions exchanged from those (not re-cut: they keep the reach
  // they were minted with until they expire or are exchanged again)
  childClip: { narrowed: number; refused: number; exchangeSessions: number };
};

/** The stream ids of every `forcedStreams` feature entry of `permissions`, once each. */
function forcedStreamIds (permissions: AccessRow['permissions']): string[] {
  const ids: string[] = [];
  for (const perm of permissions ?? []) {
    if (perm?.feature !== 'forcedStreams' || !Array.isArray(perm.streams)) continue;
    for (const id of perm.streams) if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function holdsReach (permissions: AccessRow['permissions']): boolean {
  return (permissions ?? []).some((p) => p?.feature === 'relationshipReach' && p.setting === 'allowed');
}

function forbids (permissions: AccessRow['permissions'], feature: string): boolean {
  return (permissions ?? []).some((p) => p?.feature === feature && p.setting === 'forbidden');
}

/** The consent grant an access was stamped with (server-owned), or null. */
function stampedGrantOf (row: AccessRow): string | null {
  const grantId = (row.clientData as { oauth?: { dataGrantId?: unknown } } | null | undefined)?.oauth?.dataGrantId;
  return typeof grantId === 'string' && grantId.length > 0 ? grantId : null;
}

/** The id of the access that created `child`, or null (minted by the platform, or no access reference). */
function creatorIdOf (child: AccessRow): string | null {
  // A shared access: the one it is limited to at use time.
  if (child.type === 'shared') return managingAccessIdOf(child);
  if (typeof child.createdBy !== 'string' || child.createdBy === SYSTEM_CREATED_BY) return null;
  try {
    return managingAccessBase(child.createdBy);
  } catch (_e) {
    return null;
  }
}

type Creator =
  | { kind: 'skip' }
  | { kind: 'live'; id: string; row: AccessRow }
  | { kind: 'gone'; id: string; creator: 'deleted' | 'absent' };

/** Most accesses followed from a child (a session to its grant included), as the use-time resolution does. */
const MAX_HOPS = 3;

/**
 * The creator of `child` among the live and the deleted rows: a personal one
 * is skipped (the owner reaches everything), an OAuth session (live or
 * retired) leads to its consent grant, a loop or a chain too long counts as a
 * deleted creator (refused at use time).
 */
function creatorOf (child: AccessRow, byId: Map<string, AccessRow>, deletedById: Map<string, AccessRow>): Creator {
  const first = creatorIdOf(child);
  if (first == null || first === child.id) return { kind: 'skip' };
  let id: string = first;
  const seen = new Set<string>([child.id as string]);
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (seen.has(id)) break;
    seen.add(id);
    const row: AccessRow | undefined = byId.get(id) ?? deletedById.get(id);
    if (row == null) return { kind: 'gone', id, creator: 'absent' };
    if (row.type === 'personal') return { kind: 'skip' };
    const grantId: string | null = row.type === 'app' ? stampedGrantOf(row) : null;
    if (grantId != null && grantId !== id) { id = grantId; continue; }
    if (!byId.has(id)) return { kind: 'gone', id, creator: 'deleted' };
    return { kind: 'live', id, row };
  }
  return { kind: 'gone', id, creator: 'deleted' };
}

/**
 * @param accesses the user's live accesses (the ones checked)
 * @param deleted the user's deleted accesses, used only to tell the type of a
 *   creator that is gone
 * @param now the current time, in seconds (for the creators' expiry)
 */
export async function auditAccessScope (userId: string, accesses: AccessRow[], deleted: AccessRow[] = [], now: number = Date.now() / 1000): Promise<ScopeAuditResult> {
  const result: ScopeAuditResult = {
    checked: 0, creatorGone: 0, findings: [], orphans: [], forcedStreams: [], features: [], expiry: [], reach: [], childClip: { narrowed: 0, refused: 0, exchangeSessions: 0 }
  };
  const byId = new Map<string, AccessRow>();
  for (const a of accesses) if (typeof a?.id === 'string') byId.set(a.id, a);
  const deletedById = new Map<string, AccessRow>();
  for (const a of deleted) if (typeof a?.id === 'string' && !deletedById.has(a.id)) deletedById.set(a.id, a);
  const narrowed = new Set<string>();
  const refused = new Set<string>();

  for (const child of accesses) {
    // Minted by the platform (a consent grant, an OAuth / SSO / MFA session,
    // a delegation marker): no creating access to check against, and not an
    // orphan.
    if (child == null || child.type === 'personal' || typeof child.createdBy !== 'string') continue;
    const found = creatorOf(child, byId, deletedById);
    if (found.kind === 'skip') continue;
    const creatorId = found.id;
    if (found.kind === 'gone') {
      result.creatorGone++;
      result.orphans.push({
        accessId: child.id!,
        type: String(child.type),
        creatorId,
        creator: found.creator,
        expires: typeof child.expires === 'number' ? child.expires : null,
      });
      if (found.creator === 'deleted' && child.type === 'shared') refused.add(child.id!);
      continue;
    }
    const creator = found.row;
    const clipped = child.type === 'shared';

    // Restrictions and lifetime: what the creator hands down at use time.
    const missingFeatures = (INHERITED_RESTRICTION_FEATURES as readonly string[])
      .filter((f) => forbids(creator.permissions, f) && !forbids(child.permissions, f));
    if (missingFeatures.length > 0) {
      result.features.push({ accessId: child.id!, type: String(child.type), creatorId, missingFeatures });
      if (clipped) narrowed.add(child.id!);
    }
    if (typeof creator.expires === 'number') {
      const expires = typeof child.expires === 'number' ? child.expires : null;
      const creatorExpired = creator.expires < now;
      if (creatorExpired || expires == null || expires > creator.expires) {
        result.expiry.push({ accessId: child.id!, type: String(child.type), creatorId, expires, creatorExpires: creator.expires, creatorExpired });
        if (clipped) (creatorExpired ? refused : narrowed).add(child.id!);
      }
    }

    const streamPerms: Permission[] = (child.permissions ?? [])
      .filter((p) => typeof p?.streamId === 'string')
      .map((p) => ({ streamId: p.streamId as string, level: p.level as PermissionLevel }));
    if (streamPerms.length === 0) continue;
    result.checked++;

    // Relationship reach on scopes its creator does not anchor (the rule
    // `AccessLogic.canManageAsChild` applies at creation and update).
    if (holdsReach(child.permissions)) {
      const uncovered = uncoveredAnchors(child.permissions, anchorsOfPermissions(creator.permissions));
      if (uncovered.length > 0) {
        result.reach.push({ accessId: child.id!, type: String(child.type), creatorId, uncoveredAnchors: uncovered });
        if (clipped) narrowed.add(child.id!);
      }
    }

    const childForced = forcedStreamIds(child.permissions);
    const missingStreams = forcedStreamIds(creator.permissions).filter((id) => !childForced.includes(id));
    if (missingStreams.length > 0) {
      result.forcedStreams.push({ accessId: child.id!, type: String(child.type), creatorId, missingStreams });
      if (clipped) narrowed.add(child.id!);
    }

    const logic = new AccessLogic(userId, structuredClone(creator));
    await logic.loadPermissions();
    const candidate = { type: 'shared', permissions: streamPerms.slice() };
    // The scope rules only: a creator that may no longer create accesses
    // (`accessCreation: forbidden`) still manages the ones it created.
    const fits = await logic.canManageAsChild(candidate);
    if (!fits) {
      result.findings.push({ accessId: child.id!, type: String(child.type), creatorId, reason: 'exceeds-level', missingEntries: 0 });
      if (clipped) narrowed.add(child.id!);
      continue;
    }
    const added = candidate.permissions.slice(streamPerms.length)
      .filter((p) => 'streamId' in p && typeof p.streamId === 'string').length;
    if (added > 0) {
      result.findings.push({ accessId: child.id!, type: String(child.type), creatorId, reason: 'reaches-carve-out', missingEntries: added });
      if (clipped) narrowed.add(child.id!);
    }
  }
  for (const id of refused) narrowed.delete(id);
  let exchangeSessions = 0;
  for (const a of accesses) {
    const oauth = (a?.clientData as { oauth?: { accessExchange?: unknown; dataGrantId?: unknown } } | null | undefined)?.oauth;
    if (a?.type !== 'app' || oauth?.accessExchange !== true || typeof oauth.dataGrantId !== 'string') continue;
    if (typeof a.expires === 'number' && a.expires <= now) continue;
    if (narrowed.has(oauth.dataGrantId) || refused.has(oauth.dataGrantId)) exchangeSessions++;
  }
  result.childClip = { narrowed: narrowed.size, refused: refused.size, exchangeSessions };
  return result;
}
