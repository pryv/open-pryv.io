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
 * Named-only regions are the second kind of region in this module: the
 * shared-secrets namespace and the emails container (`NAMED_REGION` in their
 * constants modules). They are not hidden absolutely: the personal access
 * reaches them by naming them. Their rules, for every access:
 *   - never in a wildcard read (`*`): reached by naming them only;
 *   - for an access other than the personal one, the region's `reach`:
 *     `own-substream`: the access reaches the substream `<root><its id>` and
 *     nothing else of the region, whatever its permissions (the region
 *     replaces the permission check: reads, listing as a parent, event
 *     creation); the root is still shown in a stream listing, as the place
 *     that holds the access's own substream.
 *     `none`: nothing of the region. Its streams are left out of what the
 *     access reads (an events.get naming them answers nothing, as a `not`
 *     does, so the permissions are left to answer the naming itself), of the
 *     single reads, of the stream listing and of the stream deletion records,
 *     and refused as a `parentId`.
 * Their writes are guarded by the owning modules, with their own error ids.
 * A named-only region may hold for some accesses only (`appliesTo`, decided on
 * server-owned properties and the access's own permission list): the CMC
 * namespace for an access under a registry client's consent (its grant, its
 * sessions, the sessions derived from them and the accesses they create) and
 * for any OAuth session that holds `relationshipReach`, whose permissions
 * there are anchors for the relationship reach methods and open no read.
 * Sessions of an app-account client are unchanged. For those accesses such a
 * region decides alone (see the type).
 *
 * Account fields hidden by configuration (`isShown: false`) are a different
 * mechanism (account store, exact ids), see `system-streams`.
 */
import { HIDDEN_REGION as CMC_HIDDEN_REGION, ANCHOR_REGION as CMC_ANCHOR_REGION } from 'cmc/src/constants.ts';
import { HIDDEN_REGION as DELEGATION_HIDDEN_REGION } from 'delegation/src/constants.ts';
import { NAMED_REGION as SHARED_SECRETS_NAMED_REGION } from 'shared-secrets/src/constants.ts';
import { NAMED_REGION as EMAILS_NAMED_REGION } from '../emails/constants.ts';

/**
 * The access properties the regions' rules may look at: server-owned
 * `clientData` (read and write exceptions), and the access's id and type
 * (named-only regions). A missing access is judged as an access other than
 * the personal one, with no id (fail closed).
 */
type HiddenRegionAccessLike = { clientData?: unknown; id?: unknown; permissions?: unknown; isPersonal?: () => boolean } | null | undefined;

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

/** A named-only region: see the module header. */
type NamedRegion = {
  /** The module that owns the region. */
  readonly owner: string;
  /**
   * Canonical local-store id of the region's root, ending with `:`; the
   * region is the root, the root without its trailing `:`, and every id
   * starting with the root.
   */
  readonly root: string;
  /** What an access other than the personal one reaches of the region. */
  readonly reach: 'own-substream' | 'none';
  /**
   * When set, the region holds only for the accesses this predicate names
   * (server-owned properties and the access's own permissions), and for them its verdict replaces the
   * permissions, as an `own-substream` region's does: with `none`, nothing of
   * it is read, listed, named as a parent or written, refused on the id
   * whether the stream exists or not. Such a region is never a wildcard
   * exclusion for the other accesses.
   */
  readonly appliesTo?: (access: HiddenRegionAccessLike) => boolean;
};

const HIDDEN_REGIONS: readonly HiddenRegion[] = Object.freeze([
  DELEGATION_HIDDEN_REGION,
  CMC_HIDDEN_REGION,
]);

// Order kept: the wildcard exclusions list the roots in this order.
const NAMED_REGIONS: readonly NamedRegion[] = Object.freeze([
  SHARED_SECRETS_NAMED_REGION,
  EMAILS_NAMED_REGION,
  CMC_ANCHOR_REGION,
]);

// The regions that hold for every access (no `appliesTo`).
const STATIC_NAMED_REGIONS: readonly NamedRegion[] = Object.freeze(NAMED_REGIONS.filter((r) => r.appliesTo == null));
const ROOTS: readonly string[] = Object.freeze(HIDDEN_REGIONS.map((r) => r.root));
const NAMED_ROOTS: readonly string[] = Object.freeze(STATIC_NAMED_REGIONS.map((r) => r.root));
const NAMED_ROOTS_OUT_OF_REACH: readonly string[] = Object.freeze(STATIC_NAMED_REGIONS.filter((r) => r.reach === 'none').map((r) => r.root));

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

// --- Named-only regions ---

function inNamedRegion (region: NamedRegion, canonical: string): boolean {
  return canonical.startsWith(region.root) || canonical === region.root.slice(0, -1);
}

/**
 * The named-only region `id` lies in (root, its colon-less spelling, or
 * below), or null. The regions that hold for every access only (see
 * `namedRegionFor` for those that hold for some accesses).
 */
function namedRegionOf (id: unknown): NamedRegion | null {
  const canonical = canonicalId(id);
  if (canonical == null) return null;
  for (const region of STATIC_NAMED_REGIONS) {
    if (inNamedRegion(region, canonical)) return region;
  }
  return null;
}

/** As `namedRegionOf`, with the regions that hold for `access` (`appliesTo`) too. */
function namedRegionFor (access: HiddenRegionAccessLike, id: unknown): NamedRegion | null {
  const canonical = canonicalId(id);
  if (canonical == null) return null;
  for (const region of NAMED_REGIONS) {
    if (region.appliesTo != null && !region.appliesTo(access)) continue;
    if (inNamedRegion(region, canonical)) return region;
  }
  return null;
}

function isPersonalAccess (access: HiddenRegionAccessLike): boolean {
  return typeof access?.isPersonal === 'function' && access.isPersonal() === true;
}

/**
 * The region's verdict on `access` reaching `id` (reading its events, naming
 * it as a parent, creating events in it): null outside every named-only
 * region and for the personal access (the ordinary rules apply); otherwise
 * true only for the access's own substream of an `own-substream` region.
 */
function reachesNamedStream (access: HiddenRegionAccessLike, id: unknown): boolean | null {
  const region = namedRegionFor(access, id);
  if (region == null || isPersonalAccess(access)) return null;
  if (region.reach !== 'own-substream') return false;
  const accessId = access?.id;
  if (typeof accessId !== 'string' || accessId.length === 0 || accessId.includes(':')) return false;
  return canonicalId(id) === region.root + accessId;
}

/**
 * The verdict an `own-substream` region gives in place of the access's
 * permissions (reads and event creation): true / false, or null when the
 * permissions decide (outside such a region, the personal access, or a
 * `none` region, whose streams the read paths leave out instead). A region
 * that holds for some accesses only (`appliesTo`) decides alone for them.
 */
function namedRegionGrant (access: HiddenRegionAccessLike, id: unknown): boolean | null {
  const region = namedRegionFor(access, id);
  if (region == null || (region.reach !== 'own-substream' && region.appliesTo == null)) return null;
  return reachesNamedStream(access, id);
}

/** Whether a stream (or its record) is withheld from `access` by a named-only region. */
function isNamedStreamWithheldFrom (access: HiddenRegionAccessLike, id: unknown): boolean {
  return reachesNamedStream(access, id) === false;
}

/** The roots of every named-only region: never in a wildcard read, for every access. */
function wildcardExcludedRoots (): readonly string[] {
  return NAMED_ROOTS;
}

/**
 * The roots of the named-only regions `access` reaches nothing of (`none`),
 * for an access other than the personal one: left out of every read it makes.
 */
function namedRootsOutOfReach (access: HiddenRegionAccessLike): readonly string[] {
  if (isPersonalAccess(access)) return [];
  const applying = NAMED_REGIONS.filter((r) => r.appliesTo != null && r.reach === 'none' && r.appliesTo(access));
  return applying.length === 0 ? NAMED_ROOTS_OUT_OF_REACH : [...NAMED_ROOTS_OUT_OF_REACH, ...applying.map((r) => r.root)];
}

/**
 * Whether `id` is shown to `access` in a stream listing (streams.get, stream
 * deletion records): never for a hidden region (a read exception does not
 * apply to listings), and for a named-only region what the access reaches,
 * plus the root of an `own-substream` region (it holds the access's own
 * substream).
 */
function isShownInListing (access: HiddenRegionAccessLike, id: unknown): boolean {
  if (isHiddenStreamId(id)) return false;
  if (reachesNamedStream(access, id) !== false) return true;
  const region = namedRegionFor(access, id)!;
  return region.reach === 'own-substream' && canonicalId(id) === region.root;
}

type StreamNode = { id?: string; children?: StreamNode[] };

/**
 * A stream tree without the nodes (and their subtrees) not shown to `access`
 * (`isShownInListing`), at any depth. The nodes kept are copied when their
 * children change; the argument is never mutated.
 */
function pruneStreamsNotShown<T extends StreamNode> (streams: T[], access: HiddenRegionAccessLike): T[] {
  if (!Array.isArray(streams)) return streams;
  const kept: T[] = [];
  for (const node of streams) {
    if (node != null && !isShownInListing(access, node.id)) continue;
    kept.push(node != null && Array.isArray(node.children)
      ? Object.assign({}, node, { children: pruneStreamsNotShown(node.children, access) })
      : node);
  }
  return kept;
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
  NAMED_REGIONS,
  namedRegionOf,
  namedRegionFor,
  reachesNamedStream,
  namedRegionGrant,
  isNamedStreamWithheldFrom,
  wildcardExcludedRoots,
  namedRootsOutOfReach,
  isShownInListing,
  pruneStreamsNotShown,
};
export type { HiddenRegion, HiddenRegionAccessLike, NamedRegion };
