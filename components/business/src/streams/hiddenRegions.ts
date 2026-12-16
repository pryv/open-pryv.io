/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Hidden stream regions: subtrees of the local store that a plugin owns and
 * that no API read ever returns, whatever the access (the personal one
 * included) and whatever its permissions. A region is a root stream id and
 * every id below it (`<root>:...`).
 *
 * One table, built at load time from the declarations the plugins export
 * (`HIDDEN_REGION` in their constants module). It is a static import, not a
 * runtime registration: every process that judges a read (the API workers,
 * the HFS worker, the previews worker) holds the same table by construction,
 * so a process cannot forget a region and fail open. A plugin adding a
 * region adds one line to the table below; a unit test checks that every
 * exported declaration is in it.
 *
 * Membership is decided by the id alone, so it holds for streams created
 * before a region was declared, after a restore, and for streams a plugin
 * creates later, with no stored flag and no migration.
 *
 * A grant never shows a hidden stream: the read paths ignore a permission
 * inside a region, and the access methods refuse to grant one. The owning
 * plugin may declare a read exception (`readException`), decided on
 * server-owned access properties only; it applies to `events.get` and to the
 * single-event side reads, never to `events.getOne`, `streams.get` nor the
 * change notifications.
 *
 * Writes follow: no API method creates, changes, moves or deletes a stream of
 * a region (nor an ancestor holding one), nor writes an event into one, for
 * any access, whether the owning plugin is active or not (the plugins write
 * through the data-access layer). The owning plugin may declare a write
 * exception (`writeException`, server-owned access properties only, for
 * `events.create`): the CMC capability posting its answer into its own
 * responses stream. The plugins' own guards refuse first where they apply,
 * with their own error ids (decided on the id, never on existence); what
 * passes them is answered as a missing stream would be.
 *
 * Account fields hidden by configuration (`isShown: false`) are a different
 * mechanism (account store, exact ids), see `system-streams`.
 */
import { HIDDEN_REGION as CMC_HIDDEN_REGION } from 'cmc/src/constants.ts';
import { HIDDEN_REGION as DELEGATION_HIDDEN_REGION } from 'delegation/src/constants.ts';

/** The access properties a read exception may look at. */
type HiddenRegionAccessLike = { clientData?: unknown } | null | undefined;

type HiddenRegion = {
  /** The plugin that owns the region. */
  readonly owner: string;
  /** Canonical local-store id of the region's root. */
  readonly root: string;
  /** `data.id` of the refusal of a permission inside the region (403). */
  readonly grantErrorId: string;
  /** Whether `access` may still read `streamId` (canonical, inside the region). */
  readonly readException?: (access: HiddenRegionAccessLike, streamId: string) => boolean;
  /**
   * The refusal of an event write into the region (`data.id` and its kind:
   * `forbidden` 403 or `invalid-operation` 400), the owning plugin's own, decided
   * on the id alone so it tells nothing of existence.
   */
  readonly eventWriteRefusal: { readonly id: string; readonly kind: 'forbidden' | 'invalidOperation' };
  /** Whether `access` may create an event in `streamId` (canonical, inside the region) through the API. */
  readonly writeException?: (access: HiddenRegionAccessLike, streamId: string) => boolean;
};

const HIDDEN_REGIONS: readonly HiddenRegion[] = Object.freeze([
  DELEGATION_HIDDEN_REGION,
  CMC_HIDDEN_REGION,
]);

const ROOTS: readonly string[] = Object.freeze(HIDDEN_REGIONS.map((r) => r.root));

// The mall addresses the local store by a `:local:` prefix: `:local:<id>` is
// the same stream as `<id>`, so every predicate judges the id it resolves to.
const LOCAL_STORE_PREFIX = ':local:';

/** The id with any leading `:local:` store prefix removed; null for a non-string. */
function canonicalId (id: unknown): string | null {
  if (typeof id !== 'string') return null;
  let canonical = id;
  while (canonical.startsWith(LOCAL_STORE_PREFIX)) canonical = canonical.slice(LOCAL_STORE_PREFIX.length);
  return canonical;
}

/** The region `id` lies in (root or below), or null. */
function regionOf (id: unknown): HiddenRegion | null {
  const canonical = canonicalId(id);
  if (canonical == null) return null;
  for (const region of HIDDEN_REGIONS) {
    if (canonical === region.root || canonical.startsWith(region.root + ':')) return region;
  }
  return null;
}

/** Whether `id` is a hidden region's root or a stream below one. */
function isHiddenStreamId (id: unknown): boolean {
  return regionOf(id) != null;
}

/**
 * As `isHiddenStreamId`, for an id as a stream query names it: a trailing
 * do-not-expand marker (`!`, the stream alone, not its children) is left out
 * first.
 */
function namesHiddenStream (id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return isHiddenStreamId(id.endsWith('!') ? id.slice(0, -1) : id);
}

/** The roots of every hidden region (canonical local-store ids). */
function hiddenRegionRoots (): readonly string[] {
  return ROOTS;
}

/**
 * Whether `access` may read `id` although it is hidden: the region's declared
 * read exception admits it. False for an id outside every region (nothing to
 * except) and for a region that declares none.
 */
function mayReadHidden (access: HiddenRegionAccessLike, id: unknown): boolean {
  const region = regionOf(id);
  if (region?.readException == null) return false;
  return region.readException(access, canonicalId(id)!);
}

/** Whether `id` is hidden from `access`: in a region and not excepted for it. */
function isHiddenFrom (access: HiddenRegionAccessLike, id: unknown): boolean {
  return isHiddenStreamId(id) && !mayReadHidden(access, id);
}

/**
 * Whether `access` may write an event into `id` although it is hidden: the
 * region's declared write exception admits it (events.create only).
 */
function mayWriteHidden (access: HiddenRegionAccessLike, id: unknown): boolean {
  const region = regionOf(id);
  if (region?.writeException == null) return false;
  return region.writeException(access, canonicalId(id)!);
}

/**
 * Whether `id`, as a stream query names it, is a stream hidden from `access`
 * (the do-not-expand marker left out first).
 */
function namesStreamHiddenFrom (access: HiddenRegionAccessLike, id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return isHiddenFrom(access, id.endsWith('!') ? id.slice(0, -1) : id);
}

export {
  HIDDEN_REGIONS,
  regionOf as hiddenRegionOf,
  isHiddenStreamId,
  namesHiddenStream,
  hiddenRegionRoots,
  mayReadHidden,
  isHiddenFrom,
  namesStreamHiddenFrom,
  mayWriteHidden,
};
export type { HiddenRegion, HiddenRegionAccessLike };
