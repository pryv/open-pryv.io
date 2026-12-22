/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Relationship reach anchors: the canonical ids of an access's own permission
 * entries at `read` or above on app scope streams (under `:_cmc:apps:`). A
 * relationship is covered when its scope stream is an anchor or below one, by
 * `:`-segment prefix (the ids under `:_cmc:apps:` encode their path). Pure
 * helpers, shared by the reach methods (`cmc/src/reachRoster.ts`) and the
 * creation checks of an access (`AccessLogic.canManageAsChild`).
 */

import { NS_APPS, canonicalLocalStreamId, isUserCreatableStreamId } from 'cmc/src/constants.ts';

type PermissionLike = { streamId?: unknown; level?: unknown };

/** The levels an anchor is held at. */
const REACH_ANCHOR_LEVELS: ReadonlySet<string> = new Set(['read', 'contribute', 'manage']);

const APPS_PREFIX = NS_APPS + ':';

/** The anchors of a permission list: canonical app scope stream ids held at read or above. */
function anchorsOfPermissions (permissions: unknown): string[] {
  if (!Array.isArray(permissions)) return [];
  const out: string[] = [];
  for (const p of permissions as PermissionLike[]) {
    if (typeof p?.streamId !== 'string' || typeof p.level !== 'string' || !REACH_ANCHOR_LEVELS.has(p.level)) continue;
    const id = canonicalLocalStreamId(p.streamId) as string;
    if (isUserCreatableStreamId(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Whether `anchors` (null: every scope) cover `scopeStreamId`, by segment prefix. */
function anchorsCover (anchors: string[] | null, scopeStreamId: string): boolean {
  if (anchors == null) return true;
  const id = canonicalLocalStreamId(scopeStreamId) as string;
  if (!id.startsWith(APPS_PREFIX)) return false;
  return anchors.some((a) => id === a || id.startsWith(a + ':'));
}

/**
 * The anchors of `permissions` on app scope streams that `anchors` (null:
 * every scope) do not cover: what an access holding `permissions` would
 * reach beyond an access anchored at `anchors`.
 */
function uncoveredAnchors (permissions: unknown, anchors: string[] | null): string[] {
  return anchorsOfPermissions(permissions).filter((a) => a.startsWith(APPS_PREFIX) && !anchorsCover(anchors, a));
}

export { REACH_ANCHOR_LEVELS, anchorsOfPermissions, anchorsCover, uncoveredAnchors };
