/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { placeHosting, regionsOf, scopeState, DEFAULT_HOSTING } from '../admin/scopes.ts';
import type { Hostings } from '../admin/scopes.ts';

/**
 * What a change of the `hostings` hierarchy would leave behind (a write of
 * the platform store's row, its removal, a seed, a command-line write): the
 * cores whose hosting the new hierarchy no longer places, and the active
 * administrator grants whose scope it turns into an orphan. Pure: the callers
 * read the hierarchies, the cores and the grants.
 *
 * - A core counts when the new hierarchy exists and does not list its hosting
 *   (`core.hosting`, `default` when unset) while the current one did, or there
 *   was none: so a first hierarchy lists every core's hosting, and a core
 *   already outside the hierarchy does not block other changes.
 * - A grant counts when its scope names something the current hierarchy knows
 *   and the new one does not (`scopeState`: `region:`, `zone:`, `hosting:`,
 *   and `hosting:default` when a first hierarchy appears).
 * - The first row of the store (`firstRow`: a write or a seed where no row is
 *   yet) is judged against every core: each core's hosting must be listed,
 *   whatever the files of the core that handles it say.
 *
 * The OAuth clients and the publishers whose regions name a region the new
 * hierarchy drops are counted apart (`droppedRegions`, `namingDropped`): a
 * warning, not a refusal.
 */

export type InUseCore = { id: string; hosting: string };
export type InUseGrant = { userId: string; role: string; scope: string };
export type HostingsInUse = { cores: InUseCore[]; grants: InUseGrant[] };

/** The hosting key of a core-info row (as `auth.hostings` and the registration read it). */
export function hostingKeyOfRow (row: { hosting?: unknown } | null | undefined): string {
  return typeof row?.hosting === 'string' && row.hosting !== '' ? row.hosting : DEFAULT_HOSTING;
}

export function hostingsInUse (before: Hostings | null, after: Hostings | null, cores: readonly InUseCore[],
  grants: readonly InUseGrant[], coreIds: readonly string[], opts: { firstRow?: boolean } = {}): HostingsInUse {
  const out: HostingsInUse = { cores: [], grants: [] };
  // The first row of the store (a write or a seed where no row is yet): the
  // hierarchy becomes every core's, so every core is judged as if there were
  // none before (the files' hierarchy of the core that handles it is no
  // reference for the others), and a grant counts when either `before` or no
  // hierarchy at all would give it something.
  const coresBefore = opts.firstRow === true ? null : before;
  if (after != null) {
    for (const core of cores) {
      const placedBefore = coresBefore == null || placeHosting(coresBefore, core.hosting) != null;
      if (placedBefore && placeHosting(after, core.hosting) == null) out.cores.push({ id: core.id, hosting: core.hosting });
    }
  }
  for (const grant of grants) {
    const okBefore = scopeState(grant.scope, before, coreIds) === 'ok' ||
      (opts.firstRow === true && scopeState(grant.scope, null, coreIds) === 'ok');
    if (okBefore && scopeState(grant.scope, after, coreIds) === 'orphan') {
      out.grants.push({ userId: grant.userId, role: grant.role, scope: grant.scope });
    }
  }
  return out;
}

/** The region keys of `before` that `after` does not list (all of them when `after` is null). */
export function droppedRegions (before: Hostings | null, after: Hostings | null): string[] {
  const kept = new Set(regionsOf(after));
  return regionsOf(before).filter((r) => !kept.has(r));
}

/** How many of the region lists (an OAuth client's, a publisher's; null or empty: every region) name one of `dropped`. */
export function namingDropped (regionLists: ReadonlyArray<readonly unknown[] | null | undefined>, dropped: readonly string[]): number {
  if (dropped.length === 0) return 0;
  const set = new Set(dropped);
  return regionLists.filter((list) => Array.isArray(list) && list.some((r) => typeof r === 'string' && set.has(r))).length;
}

/** The lists a refusal shows: at most this many cores and grants each (the totals are given apart). */
export const IN_USE_SHOWN = 20;

/** The text of a refusal, or null when nothing is in use. */
export function inUseMessage (found: HostingsInUse): string | null {
  if (found.cores.length === 0 && found.grants.length === 0) return null;
  const parts: string[] = [];
  if (found.cores.length > 0) {
    parts.push(`${found.cores.length} core(s) whose hosting it no longer lists (${found.cores.slice(0, 5).map((c) => c.id + ': ' + c.hosting).join(', ')}${found.cores.length > 5 ? ', ...' : ''})`);
  }
  if (found.grants.length > 0) {
    parts.push(`${found.grants.length} active administrator grant(s) whose scope it no longer knows (${[...new Set(found.grants.map((g) => g.scope))].slice(0, 5).join(', ')})`);
  }
  return 'The hostings hierarchy would leave ' + parts.join(' and ') +
    ': keep them in the hierarchy, or first change the cores\' core.hosting (and restart them) and the grants.';
}
