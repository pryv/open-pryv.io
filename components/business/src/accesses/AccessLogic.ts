/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { AccessType, Permission, StreamPermission, FeaturePermission } from '../types/public.ts';
const require = createRequire(import.meta.url);
/**
 * Business logic for access objects.
 */

const { deepMerge } = require('utils');
const accountStreams = require('business/src/system-streams/index.ts');
const { parseAccessRef, managingAccessBase, isManagedBy } = require('./refs.ts');
const { isInjectedPermission } = require('./injectedPermissions.ts');
const managedStorePolicy = require('./managedStorePolicy.ts');
const { MANAGED_STORE_ID, MANAGED_STORE_ROOT, isManagedStream } = managedStorePolicy;
// Named-only stream regions (the shared-secrets namespace, the emails
// container): their per-access rules live in one table.
const { reachesNamedStream, namedRegionGrant, namedRegionFor } = require('../streams/hiddenRegions.ts') as typeof import('../streams/hiddenRegions.ts');
const { anchorsOfPermissions, uncoveredAnchors } = require('./reachAnchors.ts') as typeof import('./reachAnchors.ts');
const { computableStreamParentId } = require('./computableEventIds.ts') as typeof import('./computableEventIds.ts');

const { getConfigSync } = require('@pryv/boiler');
const { storeDataUtils, getMall } = require('mall');

type StorePermissionEntry = { streamId: string; level: string | null };
type ManagedLevelCacheEntry = { revision: number; entry: StorePermissionEntry | null };

let auditIsActive: boolean | null = null;
function addAuditStreams () {
  if (auditIsActive !== null) return auditIsActive;
  auditIsActive = getConfigSync().get('audit:active');
  return auditIsActive;
}

// From the permission lexicon (permissionSet.ts): the level ranks, the
// features a child inherits as restrictions, and the capability comparison.
const { PermissionLevels, INHERITED_RESTRICTION_FEATURES, levelCapabilityExcess } = require('./permissionSet.ts');

/** Whether a permission list holds `relationshipReach: allowed`. */
function holdsRelationshipReach (permissions: Permission[] | undefined): boolean {
  return (permissions ?? []).some((p) => 'feature' in p && p.feature === 'relationshipReach' && p.setting === 'allowed');
}

/**
 * Refusal message of webhooks.create / update / test / rotateSecret for an access carrying
 * `{ feature: 'webhooks', setting: 'forbidden' }`.
 */
const WEBHOOKS_FORBIDDEN_MESSAGE = 'Webhooks are not allowed with this access: it carries the feature permission "webhooks: forbidden".';

/**
 * Refusal message of accesses.create and webhooks.create for an access
 * carrying `{ feature: 'accessCreation', setting: 'forbidden' }`.
 */
const ACCESS_CREATION_FORBIDDEN_MESSAGE = 'Creating accesses or webhooks is not allowed with this access: it carries the feature permission "accessCreation: forbidden".';

/** Features a platform access never has, as if it carried them `forbidden` (see `_featureSetting`). */
const PLATFORM_FORBIDDEN_FEATURES: ReadonlySet<string> = new Set(['webhooks', 'secretSharing']);

/**
 * An empty map keyed by client-chosen strings (stream ids, feature names): no
 * prototype, so a key such as `constructor` or `__proto__` is an ordinary
 * entry, absent until set, never an inherited member.
 */
function keyedMap<T> (): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

class AccessLogic {
  _access: Record<string, unknown>; // Access row from the DB: wider than the public Access shape (internal fields)
  _userId: string;
  _streamPermissionLevelCache: Record<string, StorePermissionEntry | null | undefined>;
  // Levels on managed streams, keyed by canonical id, valid for one revision
  // of the user policy (which can change while this object is cached).
  _managedLevelCache: Record<string, ManagedLevelCacheEntry | undefined>;
  // The account's managed stream tree as parent ids, read once (see _managedParents).
  _managedParentsRead: Promise<Map<string, string | null> | null> | null;
  // Whether this access carries the server-owned platform-access marker.
  _platformAccess: boolean;
  _streamByStorePermissionsMap!: Record<string, Record<string, StorePermissionEntry>>; // initialized in loadPermissions()
  // In-store stream ids forced into events.get queries, keyed by store id.
  _streamByStoreForced!: Record<string, string[]>; // initialized in loadPermissions()
  featurePermissionsMap!: Record<string, FeaturePermission>;
  // The one load of the maps above; shared by every caller of loadPermissions().
  _permissionsLoad: Promise<void> | null;
  // The access this one is limited to at use time (see attachManagingAccess),
  // null when none is attached.
  _managing: AccessLogic | null;
  // What the managing access resolution found for this access, when that
  // outcome cannot change (see accesses/managingAccess.ts).
  _managingOutcome?: 'none' | 'personal' | 'absent' | 'orphan';
  // mirrored from `access` via deepMerge() in constructor (definite-assign):
  id!: string;
  type!: AccessType;
  permissions!: Permission[];

  static PERMISSION_LEVEL_CONTRIBUTE: string;
  static PERMISSION_LEVEL_MANAGE: string;
  static PERMISSION_LEVEL_READ: string;
  static PERMISSION_LEVEL_CREATE_ONLY: string;

  constructor (userId: string, access: Record<string, unknown>) {
    this._access = access;
    this._userId = userId;
    this._streamPermissionLevelCache = keyedMap();
    this._managedLevelCache = keyedMap();
    this._managedParentsRead = null;
    this._permissionsLoad = null;
    this._managing = null;
    deepMerge(this, access);
    this._platformAccess = !this.isPersonal() && managedStorePolicy.isPlatformAccess(access);

    if (this.isPersonal()) return;
    if (!this.id) return; // this is an access "in" creation process

    // Work on a copy: deepMerge assigns the source's array by reference, so
    // injecting the system permissions below would otherwise mutate the
    // caller's data. Callers that go on to persist that data (e.g.
    // accesses.update's would-be narrowing check) would then write the
    // injected ':_system:account' / ':_audit:access-<id>' entries into
    // storage.
    this.permissions = this.permissions ? this.permissions.slice() : [];

    // Lock account streams by default; a later explicit entry for the same
    // stream overrides it (last entry wins).
    // This also makes the 'none' level visible in access-info API responses.
    this.permissions.unshift({ streamId: accountStreams.STREAM_ID_ACCOUNT, level: 'none' });

    // add audit permissions
    if (!addAuditStreams()) return;

    let selfAudit = true;
    for (const permission of this.permissions) {
      if ('feature' in permission && permission.feature === 'selfAudit' && permission.setting === 'forbidden') {
        selfAudit = false;
      }
    }

    // if can selfAudit add :_audit: permission
    if (selfAudit) {
      this.permissions.push({
        streamId: ':_audit:access-' + this.id,
        level: 'read'
      });
    }
  }

  isPersonal () {
    return this.type === 'personal';
  }

  isApp () {
    return this.type === 'app';
  }

  isShared () {
    return this.type === 'shared';
  }

  /**
   * Whether this access is a platform access (server-owned marker
   * `clientData.managedStorage`): it holds its stored permissions on the
   * managed store and reaches nothing outside it.
   */
  isPlatformAccess () {
    return this._platformAccess === true;
  }

  /**
   * Limits this access, at use time, to the access that manages it (null:
   * none). Every judgement then takes the narrower of what this access's own
   * permissions give and what `managing` would be given for the same question,
   * as `managing` is now (see `_clipEntry` and the readers below); the stored
   * permissions are unchanged. `managing` is expected loaded
   * (`loadPermissions`).
   *
   * The object may be the cached one shared by every request using the
   * token: when the managing object changes (a new copy after an update of
   * the managing access, or none), the level caches are replaced, never
   * emptied in place, so a computation started against the former managing
   * object writes into a map nobody reads any more.
   */
  attachManagingAccess (managing: AccessLogic | null) {
    if (managing === this) managing = null;
    if (managing === this._managing) return;
    this._managing = managing;
    this._streamPermissionLevelCache = keyedMap();
    this._managedLevelCache = keyedMap();
  }

  /** Whether a managing access is attached (see `attachManagingAccess`). */
  isClipped (): boolean {
    return this._managing != null;
  }

  /**
   * The attached managing access (see `attachManagingAccess`), or null: for a
   * reader that judges something the permission maps do not express (the
   * relationship reach anchors). Read only: never attach or load through it.
   */
  getManagingAccess (): AccessLogic | null {
    return this._managing;
  }

  /**
   * The store ids this access holds stream permission entries on, with those
   * of the attached managing access, each once: the stores whose entries
   * `getStoresPermissions` gives as candidates.
   */
  getStoreIdsWithPermissions (): string[] {
    const ids = Object.keys(this._streamByStorePermissionsMap ?? {});
    const managing = this._managing;
    if (managing != null) {
      for (const id of managing.getStoreIdsWithPermissions()) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }

  /** ---------- PERMISSION & STREAMSID LISTS --------------- */

  /**
   * Loads permissions from `this.permissions`, once per object.
   *
   * The object may be the one held in the access cache, shared by every
   * request using the token, and its permissions never change after
   * construction (an update replaces the cached object). Concurrent and later
   * callers therefore share the first load, and the maps are built aside and
   * published in one synchronous step: no reader ever sees them empty or
   * half-filled, which would read as "allowed" for feature permissions and
   * drop `none` entries and forced streams.
   */
  loadPermissions (): Promise<void> {
    if (this._permissionsLoad == null) {
      const load = this._buildPermissionMaps();
      this._permissionsLoad = load;
      // A failed load (e.g. the mall not ready) is retried by the next caller.
      load.catch(() => { if (this._permissionsLoad === load) this._permissionsLoad = null; });
    }
    return this._permissionsLoad;
  }

  async _buildPermissionMaps () {
    if (!this.permissions) {
      return;
    }

    const featurePermissionsMap: Record<string, FeaturePermission> = keyedMap();
    const streamByStorePermissionsMap: Record<string, Record<string, StorePermissionEntry>> = keyedMap();
    const streamByStoreForced: Record<string, string[]> = keyedMap();

    for (const perm of this.permissions) {
      if ('streamId' in perm && perm.streamId != null) {
        await this._loadStreamPermission(perm, streamByStorePermissionsMap);
      } else if ('feature' in perm && perm.feature != null) {
        this._loadFeaturePermission(perm, featurePermissionsMap, streamByStoreForced);
      }
    }

    // Publish together, with a fresh level cache: a level is only ever
    // computed from complete maps.
    this.featurePermissionsMap = featurePermissionsMap;
    this._streamByStorePermissionsMap = streamByStorePermissionsMap;
    this._streamByStoreForced = streamByStoreForced;
    this._streamPermissionLevelCache = keyedMap();
    this._managedLevelCache = keyedMap();
    this._managedParentsRead = null;
  }

  async _loadStreamPermission (perm: StreamPermission, streamByStorePermissionsMap: Record<string, Record<string, StorePermissionEntry>>) {
    const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId);
    // A platform access reaches the managed store only: any other stream
    // permission it holds (`*` included) is ignored, whatever wrote it. The
    // entries the server injects (account lock, own audit trail) stay.
    if (this.isPlatformAccess() && storeId !== MANAGED_STORE_ID && !isInjectedPermission(perm, this.id)) return;
    // One level per stream: keyed by (store, in-store id), so of two entries
    // for one stream (in any spelling) the LAST one wins. The API refuses
    // such requests, so only rows stored before that (or written
    // storage-direct) can hold two; `mergeStreamPermissions` collapses them
    // the same way (last wins) when the OAuth paths next write the row.
    if (streamByStorePermissionsMap[storeId] == null) streamByStorePermissionsMap[storeId] = keyedMap();
    streamByStorePermissionsMap[storeId][storeStreamId] = { streamId: storeStreamId, level: perm.level };

    if (perm.streamId === '*') { // add mall stores to permissions
      const mall = await getMall();
      const mallStoreIds = mall.includedInStarPermissions;
      for (const mallStoreId of mallStoreIds) {
        if (streamByStorePermissionsMap[mallStoreId] == null) streamByStorePermissionsMap[mallStoreId] = keyedMap();
        streamByStorePermissionsMap[mallStoreId]['*'] = { streamId: '*', level: perm.level };
      }
    }
  }

  /**
   * The stream permission entries (in-store ids) this access holds on a store,
   * empty when none. For the managed store and a non-platform access: the
   * candidate entries of `_managedCandidateEntries`.
   */
  getStoresPermissions (storeId: string): StorePermissionEntry[] {
    const own = this._ownStoresPermissions(storeId);
    const managing = this._managing;
    if (managing == null) return own;
    // Limited by a managing access: its entries are candidates too (a `*` of
    // this access may reach a stream only through one of them), each in-store
    // id once. Candidates only: the callers judge each one.
    const out = own.slice();
    for (const entry of managing.getStoresPermissions(storeId)) {
      if (!out.some((e) => e.streamId === entry.streamId)) out.push(entry);
    }
    return out;
  }

  _ownStoresPermissions (storeId: string): StorePermissionEntry[] {
    if (storeId === MANAGED_STORE_ID && !this.isPlatformAccess()) return this._managedCandidateEntries();
    const storeStreamPermissionMap = this._streamByStorePermissionsMap[storeId];
    if (storeStreamPermissionMap == null) return [];
    return Object.values(storeStreamPermissionMap);
  }

  /**
   * The managed-store entries (in-store ids) a non-platform access may reach
   * something through: its own (none for the personal access) and the user
   * policy's, each id once. Candidates only: callers judge each one with a
   * `can*` method, which applies the policy cap.
   */
  _managedCandidateEntries (): StorePermissionEntry[] {
    const out: StorePermissionEntry[] = this.isPersonal()
      ? []
      : Object.values(this._streamByStorePermissionsMap?.[MANAGED_STORE_ID] ?? {});
    for (const entry of managedStorePolicy.userPolicyEntries()) {
      if (!out.some((e) => e.streamId === entry.streamId)) out.push(entry);
    }
    return out;
  }

  /**
   * In-store ids of the managed store, for a non-platform access, whose own
   * entry has one of `levels` (or no level), or whose user-policy entry has
   * one of `policyLevels`.
   */
  _managedIdsWithLevel (levels: string[], policyLevels: string[]): string[] {
    const res: string[] = [];
    if (!this.isPersonal()) {
      for (const perm of Object.values(this._streamByStorePermissionsMap?.[MANAGED_STORE_ID] ?? {})) {
        if (perm.level == null || levels.includes(perm.level)) res.push(perm.streamId);
      }
    }
    for (const entry of managedStorePolicy.userPolicyEntries()) {
      if (policyLevels.includes(entry.level) && !res.includes(entry.streamId)) res.push(entry.streamId);
    }
    return res;
  }

  /**
   * The entry this access holds on exactly this in-store stream id (no parent
   * walk), or null / undefined when none.
   */
  getStreamPermission (storeId: string, streamId: string) {
    const storeStreamPermissionMap = this._streamByStorePermissionsMap[storeId];
    if (storeStreamPermissionMap == null) return null;
    return storeStreamPermissionMap[streamId];
  }

  /**
   * The explicit stream entries, in every store, at `read` rank or above
   * (`create-only` included): the roots streams.get lists for this access.
   */
  getListableStreamIds () {
    const res: Array<{ streamId: string; storeId: string }> = [];
    if (this._streamByStorePermissionsMap != null) {
      for (const storeId of Object.keys(this._streamByStorePermissionsMap)) {
        const storePermissions = this._streamByStorePermissionsMap[storeId];
        for (const perm of Object.values(storePermissions)) {
          if ((perm.streamId != null) && perm.level != null && isHigherOrEqualLevel(perm.level, 'read')) {
            res.push({ streamId: perm.streamId, storeId });
          }
        }
      }
    }
    // Limited by a managing access: its listable entries are candidates too,
    // after this access's own; the caller judges each one (`canListStream`).
    const managing = this._managing;
    if (managing != null) {
      for (const listable of managing.getListableStreamIds()) {
        if (!res.some((r) => r.storeId === listable.storeId && r.streamId === listable.streamId)) res.push(listable);
      }
    }
    return res;
  }

  /**
   * In-store ids excluded from stream listing in a store: entries at `none`
   * or without a level, plus the hidden account streams for the local store
   * and for the account store (`parentId: ':_system:account'` lists through
   * the account store). Managed store: see the rule below.
   */
  getCannotListStreamsStreamIds (storeId: string): string[] {
    const own = this._ownCannotListStreamsStreamIds(storeId);
    // Limited by a managing access: what either side keeps out of listing.
    return this._managing == null ? own : unionOf(own, this._managing.getCannotListStreamsStreamIds(storeId));
  }

  _ownCannotListStreamsStreamIds (storeId: string): string[] {
    if (storeId === MANAGED_STORE_ID && !this.isPlatformAccess()) {
      // Personal: the policy's `none` entries. Other accesses: their own and
      // the policy's `none` entries, and every `create-only` entry of either
      // side (combined with `read` on the other it leaves nothing; hiding it
      // also when it leaves `create-only` errs on the side of less).
      return this.isPersonal()
        ? this._managedIdsWithLevel([], ['none'])
        : this._managedIdsWithLevel(['none', 'create-only'], ['none', 'create-only']);
    }
    const res: string[] = (storeId === storeDataUtils.LocalStoreId || storeId === storeDataUtils.AccountStoreId)
      ? ([] as string[]).concat(accountStreams.hiddenStreamIds)
      : [];

    if (this._streamByStorePermissionsMap == null) return res;
    const perms = this._streamByStorePermissionsMap[storeId];
    if (perms == null) return res;

    for (const perm of Object.values(perms)) {
      if (perm.level == null || perm.level === 'none') {
        res.push(storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId)[1]);
      }
    }
    return res;
  }

  /**
   * get StreamIds with explicit "no-read" permissions: "none" and "create-only"
   * (a "create-only" stream is excluded from reads even when a parent grants "read")
   */
  getForbiddenGetEventsStreamIds (storeId: string): string[] {
    const own = this._ownForbiddenGetEventsStreamIds(storeId);
    // Limited by a managing access: what either side withholds from reading.
    return this._managing == null ? own : unionOf(own, this._managing.getForbiddenGetEventsStreamIds(storeId));
  }

  _ownForbiddenGetEventsStreamIds (storeId: string): string[] {
    // Managed store, non-platform access: what either side withholds (the
    // narrower of `create-only` and any level never reads).
    if (storeId === MANAGED_STORE_ID && !this.isPlatformAccess()) {
      return this._managedIdsWithLevel(['none', 'create-only'], ['none', 'create-only']);
    }
    if (this._streamByStorePermissionsMap == null) return [];
    const localPerms = this._streamByStorePermissionsMap[storeId];
    if (localPerms == null) return [];
    const res: string[] = [];

    for (const perm of Object.values(localPerms)) {
      if (perm.level === 'create-only' || perm.level == null || perm.level === 'none') {
        res.push(storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId)[1]);
      }
    }
    return res;
  }

  /**
   * In-store ids the `forcedStreams` feature permission forces into
   * events.get queries on a store: null before `loadPermissions`, undefined
   * when the access has none there.
   */
  getForcedStreamsGetEventsStreamIds (storeId: string): string[] | null | undefined {
    if (this._streamByStoreForced == null) return null;
    const own = this._streamByStoreForced[storeId];
    const managing = this._managing;
    if (managing == null) return own;
    // Limited by a managing access: the forced streams of both sides (the
    // readers require an event to sit in each of them, so more only narrows).
    const theirs = managing.getForcedStreamsGetEventsStreamIds(storeId);
    if (theirs == null || theirs.length === 0) return own;
    return unionOf(own ?? [], theirs);
  }

  _loadFeaturePermission (perm: FeaturePermission, featurePermissionsMap: Record<string, FeaturePermission>, streamByStoreForced: Record<string, string[]>) {
    // One entry per feature: a later one replaces an earlier one.
    featurePermissionsMap[perm.feature] = perm;
    // `forcedStreams` cannot be written through the API (the access schema
    // refuses it), but accesses migrated from v1 hold it: the v1 1.7.0
    // migration turned tag permissions into `{ feature: 'forcedStreams',
    // streams: [...] }`. Reading it keeps their narrowing of events.get;
    // dropping this read would widen those accesses.
    if (perm.feature === 'forcedStreams') { // load them by store
      const forced = perm as FeaturePermission & { streams?: string[] };
      // Mirror getForbiddenGetEventsStreamIds(): group each stream by its
      // parsed store id and keep the in-store id (the consumer pushes these
      // into per-store stream queries).
      for (const streamId of forced.streams ?? []) {
        const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(streamId);
        if (streamByStoreForced[storeId] == null) streamByStoreForced[storeId] = [];
        streamByStoreForced[storeId].push(storeStreamId);
      }
    }
  }

  /** ---------- GENERIC --------------- */

  /**
   * Method-level gate. Returns true when allowed, false for a generic refusal,
   * or the refusal message itself when a specific one applies.
   */
  can (methodId: string): boolean | string {
    switch (methodId) {
      // -- Account
      case 'account.get':
      case 'account.update':
      case 'account.changePassword':
      case 'account.changeUsername':
      case 'account.usernameChanges':
      case 'account.externalIds.claim':
      case 'account.externalIds.list':
      case 'account.externalIds.release':
      case 'account.externalIds.replace':
      case 'account.getAutoDeletion':
      case 'account.setAutoDeletion':
      case 'account.reactivate':
      case 'account.getGroupSettings':
      case 'account.setGroupSettings':
      case 'account.addressAliases.create':
      case 'account.addressAliases.list':
      case 'account.addressAliases.delete':
        return this.isPersonal();

      // -- Accesses
      case 'accesses.checkApp':
        return this.isPersonal();
      case 'accesses.get':
      case 'accesses.getOne':
      case 'accesses.create':
      case 'accesses.update':
        return !this.isShared();

      // -- Relationship reach: judged by the methods (canReachRelationships
      // on the caller and its principal), for their own refusal ids;
      // `cmc.reachId` by the record's read permission, for a single 404.
      case 'cmc.reachRoster':
      case 'cmc.reachAccess':
      case 'cmc.reachId':
        return true;

      // -- Profile
      case 'profile.get':
      case 'profile.update':
        return this.isPersonal();

      // -- Webhooks
      case 'webhooks.create':
        if (this.isPersonal()) return false;
        // A webhook acts with this access's reach on the server's side, like
        // an access it would create: `accessCreation: forbidden` bars it too.
        if (!this.canCreateAccesses()) return ACCESS_CREATION_FORBIDDEN_MESSAGE;
        return this.canUseWebhooks() || WEBHOOKS_FORBIDDEN_MESSAGE;
      case 'webhooks.update':
      case 'webhooks.test':
      case 'webhooks.rotateSecret':
        return this.canUseWebhooks() || WEBHOOKS_FORBIDDEN_MESSAGE;

      default:
        throw (new Error('Unknown method.id: ' + methodId));
    }
  }

  /** ----------- ACCESSES -------------- */

  // -- accesses.get
  canListAnyAccess () {
    return this.isPersonal();
  }

  // Whether this access may delete the given access.
  async canDeleteAccess (access: { type: string; id?: string; createdBy?: string; clientData?: unknown }) {
    // A platform access is out of reach of every other access of the
    // account, the owner's included (the API answers as if it did not exist).
    if (!this.isPlatformAccess() && managedStorePolicy.isPlatformAccess(access)) return false;
    // The account owner can do everything.
    if (this.isPersonal()) return true;
    // App and Shared accesses can delete themselves (selfRevoke)
    if (access.id === this.id) {
      return this._canSelfRevoke();
    }

    if (this.isShared()) return false;

    // App token can delete the shared accesses it created, under a caller id
    // included (`createdBy` is then `<id> <callerId>`): the same rule as
    // canUpdateAccess (an app only ever creates shared accesses, so a row of
    // another type naming it as creator is not one it manages).
    if (access.type !== 'shared') return false;
    return isManagedBy(access, this.id);
  }

  // Whether the current access can update the given target access.
  // Encodes the update matrix (no self-update, personal-immutable, app can
  // only update shared accesses it manages). Does NOT check whether the
  // proposed changes are valid: that is the chain-rules check at apply
  // time. Chain match is by `base`
  // (`managingAccessBase(target.createdBy) === this.id`, caller id and
  // serial ignored), not by composite id.
  async canUpdateAccess (target: Record<string, unknown>): Promise<boolean> {
    if (target == null) return false;
    // No self-update: mutation always flows top-down from a parent.
    // Parse the target id so a future composite-form ref still matches the
    // caller's bare-base `this.id`.
    if (typeof target.id !== 'string') return false;
    if (parseAccessRef(target.id).base === this.id) return false;
    // Personal accesses are fully immutable via this method.
    if (target.type === 'personal') return false;
    // A platform access is out of reach of every other access of the account.
    if (!this.isPlatformAccess() && managedStorePolicy.isPlatformAccess(target)) return false;
    // Owner identity: personal accesses can update any non-personal access
    // they own (subject to chain rules applied at write time).
    if (this.isPersonal()) return true;
    // Shared accesses cannot update anything.
    if (this.isShared()) return false;
    // App accesses can update only shared accesses they directly manage.
    if (target.type !== 'shared') return false;
    if (typeof target.createdBy !== 'string') return false;
    const parentBase = managingAccessBase(target.createdBy);
    return parentBase === this.id;
  }

  /**
   * Push restrictions this access carries onto a candidate child.
   *
   * Applied wherever a child's permission set is decided (creation AND update),
   * because a restriction a child can shed by simply not asking for it is not a
   * restriction: the parent would just mint an unrestricted child and use that.
   */
  inheritRestrictions (candidate: { permissions?: Permission[] }) {
    for (const feature of INHERITED_RESTRICTION_FEATURES as readonly string[]) {
      if (this._featureAllowed(feature)) continue;
      if (!Array.isArray(candidate.permissions)) candidate.permissions = [];
      // An entry the child already asks for (any setting) is kept as is: an
      // `allowed` one is refused by _canCreateAccessWithFeaturePermission.
      const already = candidate.permissions.some(
        (p) => 'feature' in p && p.feature === feature);
      if (!already) {
        candidate.permissions.push({ feature, setting: 'forbidden' } as Permission);
      }
    }
    return candidate;
  }

  /**
   * Whether this access may create the given access. For an app access the
   * candidate gets this access's restrictions and carve-outs added (see
   * `canManageAsChild`).
   */
  async canCreateAccess (candidate: { permissions?: Permission[]; [k: string]: unknown }) {
    // The account owner can do everything, but on the managed store, where
    // it hands on at most what the user policy gives it.
    if (this.isPersonal()) return await this._managedPermissionsWithinReach(candidate.permissions);
    // An access carrying `accessCreation: forbidden` creates no access.
    if (!this.canCreateAccesses()) return false;
    return await this.canManageAsChild(candidate);
  }

  /**
   * Whether `candidate` fits as an access this one manages: the scope rules
   * of `canCreateAccess` without the `accessCreation` gate. Also what an
   * update of a managed access, or of this access with the accesses it
   * manages, is checked against: an access that may not create accesses any
   * more still manages the ones it created before.
   */
  async canManageAsChild (candidate: { type?: unknown; permissions?: Permission[] }) {
    if (this.isPersonal()) return await this._managedPermissionsWithinReach(candidate.permissions);
    // Restrictions ride along before the permission set is judged, so they
    // survive both accesses.create and accesses.update.
    this.inheritRestrictions(candidate);
    // Shared accesses don't manage anything.
    if (this.isShared()) return false;

    // App accesses can only manage shared accesses.
    if (candidate.type !== 'shared') return false;

    let hasStreamPermissions = false;
    for (const perm of (candidate.permissions ?? [])) {
      if ('streamId' in perm && perm.streamId != null) {
        hasStreamPermissions = true;
        const myLevel = await this._getStreamPermissionLevel(perm.streamId);
        // The child may hold no capability this access lacks on the stream
        // (the capability table, not the level rank: `create-only` ranks with
        // `contribute` but cannot read). A `create-only` access may therefore
        // create a `create-only` or `none` child there, and nothing that reads.
        if (!myLevel || !Object.hasOwn(PermissionLevels, perm.level) ||
            levelCapabilityExcess(perm.level, myLevel).length > 0) {
          return false;
        }
      } else if ('feature' in perm && perm.feature != null) {
        const allow = this._canCreateAccessWithFeaturePermission(perm);
        if (!allow) return false;
      }
    }
    // can only manage shared accesses with permissions
    if (!hasStreamPermissions) return false;
    // Relationship reach: the child's anchors (its app scope streams) must be
    // anchors of this access too, or below one. A level reached through a
    // broader entry (`*`) anchors nothing: this access reaches no
    // relationship there, so neither may what it manages.
    if (holdsRelationshipReach(candidate.permissions) &&
        uncoveredAnchors(candidate.permissions, anchorsOfPermissions(this.permissions)).length > 0) {
      return false;
    }

    // Accepted: carry this access's forced streams and narrower entries into the child.
    this.inheritForcedStreams(candidate);
    await this.inheritCarveOuts(candidate);
    return true;
  }

  /**
   * Append this access's forced streams to the candidate child, in the shape
   * they are stored in (`{ feature: 'forcedStreams', streams }`, the union of
   * every such entry), so the child's event reads stay inside them as this
   * access's do. Without it a holder could create a child that reads around
   * the constraint. A candidate cannot ask for forced streams itself
   * (`_canCreateAccessWithFeaturePermission` refuses the name), so this is
   * the only entry of that feature it carries.
   *
   * Mutates `candidate.permissions` in place: callers persist that array.
   */
  inheritForcedStreams (candidate: { permissions?: Permission[] }) {
    const streams: string[] = [];
    for (const perm of (this.permissions ?? []) as unknown as Array<Record<string, unknown> | null>) {
      if (perm?.feature !== 'forcedStreams' || !Array.isArray(perm.streams)) continue;
      for (const streamId of perm.streams) {
        if (typeof streamId === 'string' && !streams.includes(streamId)) streams.push(streamId);
      }
    }
    if (streams.length === 0) return candidate;
    if (!Array.isArray(candidate.permissions)) candidate.permissions = [];
    candidate.permissions.push({ feature: 'forcedStreams', streams } as unknown as Permission);
    return candidate;
  }

  /**
   * Whether every managed-store stream permission of `permissions` is within
   * this access's own level there (for the personal access: the user
   * policy): refused when this access holds no level there, a lower rank, or
   * `create-only` (stricter than the capability rule of `canManageAsChild`,
   * which lets a `create-only` access hand on `create-only`). A `none` entry
   * only narrows and is always accepted. Other permissions are not judged
   * here.
   */
  async _managedPermissionsWithinReach (permissions: Permission[] | undefined): Promise<boolean> {
    for (const perm of permissions ?? []) {
      if (!('streamId' in perm) || !isManagedStream(perm.streamId)) continue;
      if (perm.level === 'none') continue;
      const myLevel = await this._getStreamPermissionLevel(perm.streamId);
      if (!myLevel || isLowerLevel(String(myLevel), perm.level) || myLevel === 'create-only') return false;
    }
    return true;
  }

  /**
   * Append to the candidate this access's own entries that are narrower than
   * what the candidate gets at the same stream through a broader grant, so a
   * child never reaches a subtree its creator is kept out of. Example: an
   * access holding `{A: read}, {A/B: none}` that creates `{A: read}` gives the
   * child `{A/B: none}` too.
   *
   * Mutates `candidate.permissions` in place: callers persist that array.
   * Known gap: a stream moved under a granted stream after the child was
   * created is not covered.
   */
  async inheritCarveOuts (candidate: { permissions?: Permission[] }) {
    if (this.isPersonal()) return candidate;
    if (!Array.isArray(candidate.permissions)) return candidate;
    // The stored entries, not the ones the constructor injects.
    const own = Array.isArray(this._access.permissions) ? this._access.permissions as Permission[] : [];

    const key = (storeId: string, streamId: string) => storeId + '\u0000' + streamId;
    const granted = new Map<string, string>(); // candidate entries by store + in-store id
    for (const perm of candidate.permissions) {
      if (!('streamId' in perm) || typeof perm.streamId !== 'string') continue;
      const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId);
      granted.set(key(storeId, storeStreamId), perm.level);
    }

    const mall = await getMall();
    const starStores = new Set<string>(mall.includedInStarPermissions);

    type Entry = { streamId: string; at: string; level: string; inherited: string; between: string[] };
    const entries: Entry[] = [];
    for (const perm of own) {
      if (!('streamId' in perm) || typeof perm.streamId !== 'string') continue;
      const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId);
      if (storeId === storeDataUtils.LocalStoreId && storeStreamId === '*') continue;
      if (granted.has(key(storeId, storeStreamId))) continue; // checked as an explicit request

      // Walk up to the candidate's nearest explicit ancestor.
      const between: string[] = [];
      let inherited: string | undefined;
      const seen = new Set<string>();
      let current: string | null = null;
      if (storeStreamId !== '*') {
        current = await this._parentIdOf(storeId, storeStreamId);
      }
      while (current != null && !seen.has(current)) {
        seen.add(current);
        const level = granted.get(key(storeId, current));
        if (level !== undefined) { inherited = level; break; }
        between.push(key(storeId, current));
        current = await this._parentIdOf(storeId, current);
      }
      if (inherited === undefined && storeStreamId !== '*') inherited = granted.get(key(storeId, '*'));
      if (inherited === undefined && storeId !== storeDataUtils.LocalStoreId && starStores.has(storeId)) {
        inherited = granted.get(key(storeDataUtils.LocalStoreId, '*'));
      }
      if (inherited === undefined) continue; // not covered by the candidate

      entries.push({ streamId: perm.streamId, at: key(storeId, storeStreamId), level: narrowerLevel(perm.level, inherited), inherited, between });
    }

    // A carve-out also shadows the entries below it that merely match the
    // candidate's level, so those are re-stated to keep their exact reach.
    const carved = new Set(entries.filter((e) => e.level !== e.inherited).map((e) => e.at));
    for (const e of entries) {
      if (e.level === e.inherited && !e.between.some((k) => carved.has(k))) continue;
      candidate.permissions.push({ streamId: e.streamId, level: e.level } as Permission);
    }
    return candidate;
  }

  /** ------------ STREAMS ------------- */

  // The managed store is judged before every personal shortcut: there the
  // personal access holds the user-policy level only.

  async canListStream (streamId: string) {
    if (this.isPersonal() && !isManagedStream(streamId)) return true;

    // A named-only region decides alone, whatever the permissions: an access
    // lists only its own shared-secret substream (so listing cannot be used to
    // enumerate which other accesses have secrets outstanding), and nothing of
    // the emails container.
    const named = reachesNamedStream(this, streamId);
    if (named != null) return named;

    const level = await this._getStreamPermissionLevel(streamId);
    return !!(((level != null) && isHigherOrEqualLevel(level, 'read')));
  }

  async canCreateChildOnStream (streamId: string) {
    return await this._canManageStream(streamId);
  }

  async canDeleteStream (streamId: string) {
    return await this._canManageStream(streamId);
  }

  async canUpdateStream (streamId: string) {
    return await this._canManageStream(streamId);
  }

  /** @private Whether the access holds `manage` on the stream (`create-only` never does). */
  async _canManageStream (streamId: string) {
    if (this.isPersonal() && !isManagedStream(streamId)) return true;
    // A region that holds for some accesses only (the CMC namespace for an
    // anchored access) is managed by none of them, whatever their level.
    if (namedRegionFor(this, streamId)?.appliesTo != null) return false;
    const level = await this._getStreamPermissionLevel(streamId || undefined);
    if (level === 'create-only') return false;
    return (level != null) && isHigherOrEqualLevel(level, 'manage');
  }

  /**
   * Whether a managed stream does not exist for this access: a stream of the
   * managed store (not its root) on which an access that is no platform
   * access holds no level or `none` (the user policy does not cover it for
   * the holder; for an access the holder created, the narrower of its own
   * grant and the policy). The API answers such a stream as an absent one,
   * whether it exists or not, so its existence is never told. Any spelling.
   */
  async isManagedStreamWithheld (streamId: string): Promise<boolean> {
    if (typeof streamId !== 'string') return false;
    const canonicalId = storeDataUtils.canonicalStreamId(streamId);
    if (!isManagedStream(canonicalId) || canonicalId === MANAGED_STORE_ROOT || this.isPlatformAccess()) return false;
    const level = (await this._managedStoreLevel(canonicalId))?.level ?? null;
    return level == null || level === 'none';
  }

  /** ------------ EVENTS --------------- */

  async canGetEventsOnStream (streamId: string, storeId: string) {
    const fullStreamId = storeDataUtils.getFullItemId(storeId, streamId);
    if (this.isPersonal() && !isManagedStream(fullStreamId)) return true;

    // Shared secrets are readable only by the access that created them, whatever
    // else that access was granted: a broad `*` permission must not become a way
    // to read another app's one-time secrets, nor naming the namespace root a
    // way to read them all. (A personal token, handled above, still sees the
    // whole account.) The region's verdict, from the table of regions.
    const granted = namedRegionGrant(this, streamId);
    if (granted != null) return granted;

    const level = await this._getStreamPermissionLevel(fullStreamId);
    if (level == null || level === 'create-only') return false;
    return isHigherOrEqualLevel(level, 'read');
  }

  /**
   * Whether the access reads the whole store: personal, or `*` read with no
   * "none" / "create-only" exception (other than the entries the server
   * injects) and no forced streams. For records that name no stream (deletion
   * records keep none), which cannot be filtered stream by stream.
   */
  async canReadWholeStore (storeId: string): Promise<boolean> {
    const managing = this._managing;
    if (!(await this._ownCanReadWholeStore(storeId))) return false;
    // Limited by a managing access: it must read the whole store too.
    return managing == null || await managing.canReadWholeStore(storeId);
  }

  async _ownCanReadWholeStore (storeId: string): Promise<boolean> {
    const managed = storeId === MANAGED_STORE_ID;
    if (this.isPersonal() && !managed) return true;
    if (!(await this.canGetEventsOnStream('*', storeId))) return false;
    // Managed store, non-platform access: the user policy must also read the
    // whole store (its root readable, checked above, and no entry withholding).
    if (managed && !this.isPlatformAccess() && managedStorePolicy.userPolicyWithholdsReading()) return false;
    if (this.isPersonal()) return true;
    const forced = this.getForcedStreamsGetEventsStreamIds(storeId);
    if (forced != null && forced.length > 0) return false;
    for (const perm of this.permissions ?? []) {
      if (!('streamId' in perm) || perm.streamId == null || isInjectedPermission(perm, this.id)) continue;
      if (perm.level !== 'none' && perm.level !== 'create-only') continue;
      if (storeDataUtils.parseStoreIdAndStoreItemId(perm.streamId)[0] === storeId) return false;
    }
    return true;
  }

  async canCreateEventsOnStream (streamId: string) {
    if (this.isPersonal() && !isManagedStream(streamId)) return true;
    // Same deny-by-default as reading: without this, a `*` contribute grant
    // lets an access write into (and, via the delete-as-discard path, burn)
    // another access's shared secrets.
    const granted = namedRegionGrant(this, streamId);
    if (granted != null) return granted;
    // Account fields are written by the personal access only, whatever level
    // an access was granted on them (one stored before this rule included).
    if (isAccountStream(streamId)) return false;
    const level = await this._getStreamPermissionLevel(streamId);
    return (level != null) && isHigherOrEqualLevel(level, 'contribute');
  }

  async canUpdateEventsOnStream (streamId: string) {
    if (this.isPersonal() && !isManagedStream(streamId)) return true;
    const level = await this._getStreamPermissionLevel(streamId);
    if (level === 'create-only') return false;
    return await this.canCreateEventsOnStream(streamId);
  }

  /**
   * True when the nearest grant governing this stream (own, an ancestor's, or
   * `*`) withholds reading: `none`, `create-only` or no level. A stream with no
   * grant at all is not forbidden, only not readable. Same set events.get
   * excludes from its results.
   */
  async isStreamForbiddenForReading (fullStreamId: string): Promise<boolean> {
    const managing = this._managing;
    if (await this._ownStreamForbiddenForReading(fullStreamId)) return true;
    // Limited by a managing access: what it is kept from reading too. (The
    // check above is already on the narrower level; where the managing access
    // holds no grant on a stream this access holds one on, that level is
    // `none`: stricter than the managing access's own rule, on purpose.)
    return managing != null && await managing.isStreamForbiddenForReading(fullStreamId);
  }

  async _ownStreamForbiddenForReading (fullStreamId: string): Promise<boolean> {
    fullStreamId = storeDataUtils.canonicalStreamId(fullStreamId);
    if (isManagedStream(fullStreamId)) {
      const entry = await this._managedStoreLevel(fullStreamId);
      if (entry == null) return false;
      return entry.level == null || entry.level === 'none' || entry.level === 'create-only';
    }
    if (this.isPersonal()) return false;
    // The entry itself, not a later read of the cache: the cache may be
    // replaced meanwhile (see attachManagingAccess).
    const permission = await this._streamEntry(fullStreamId);
    if (permission == null) return false;
    return permission.level == null || permission.level === 'none' || permission.level === 'create-only';
  }

  /**
   * True when `streamId` is `ancestorId` or one of its descendants, in the
   * given store (in-store ids).
   */
  async isStreamWithin (storeId: string, streamId: string, ancestorId: string) {
    const mall = await getMall();
    let current: string | null = streamId;
    const seen = new Set<string>();
    while (current != null && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      const stream: { parentId?: string | null } | null = await mall.streams.getOneWithNoChildren(this._userId, current, storeId);
      current = stream?.parentId ?? null;
    }
    return false;
  }

  /**
   * The level this access holds on a stream: on the managed store, see
   * `_managedStoreLevel`; elsewhere `manage` for the personal access, else the
   * nearest own entry up the parent chain, else the store's `*` entry.
   * @param fullStreamId the stream id in any spelling (`:{storeId}:{streamId}`
   *   or a local id); undefined is judged as `*`
   */
  async _getStreamPermissionLevel (fullStreamId: string | undefined) {
    if (fullStreamId == null) fullStreamId = '*'; // e.g. `_canManageStream` with no stream id (a root-level parent)

    // Judge the store the id routes to, whatever spelling the caller used:
    // `:local::system:email` is the account field `:system:email`, not a
    // local stream a `*` grant on the local store would reach. Every `can*`
    // check and the level cache key the canonical id; a canonical id is
    // unchanged. (The permission map itself is built from the stored ids as
    // written: a stored alias stays the inert entry it always was.)
    const canonicalId: string = storeDataUtils.canonicalStreamId(fullStreamId);
    // The managed store first: there no access, the personal one included,
    // holds more than the managed-store rules give.
    if (isManagedStream(canonicalId)) return (await this._managedStoreLevel(canonicalId))?.level ?? null;

    if (this.isPersonal()) return 'manage';
    return (await this._streamEntry(canonicalId))?.level;
  }

  /**
   * The entry governing a stream outside the managed store (canonical id),
   * limited by the attached managing access (see `_clipEntry`), cached.
   * The cache and the managing access are taken before the first `await`, and
   * the result goes into that cache: one computed against a managing access
   * replaced meanwhile lands in a map nobody reads any more.
   */
  async _streamEntry (canonicalId: string): Promise<StorePermissionEntry | null | undefined> {
    const levels = this._streamPermissionLevelCache;
    const managing = this._managing;
    const cached = levels[canonicalId];
    if (cached != null) return cached;

    let permissions: StorePermissionEntry | null | undefined = await this._getStreamPermissions(canonicalId);
    if (managing != null) permissions = await this._clipEntry(permissions, canonicalId, managing);
    levels[canonicalId] = permissions;
    return permissions;
  }

  /**
   * The narrower of an own entry and the level the managing access holds on
   * the same stream: unchanged when this access has no level there (nothing
   * to narrow) or when the entry is one the server injects for this access
   * (its own audit trail, the account lock), which its managing access has no
   * say on. Where the managing access holds no level, `none`.
   */
  async _clipEntry (own: StorePermissionEntry | null | undefined, canonicalId: string, managing: AccessLogic): Promise<StorePermissionEntry | null | undefined> {
    if (own == null || own.level == null) return own;
    // A named-only region that decides alone for this access (its own
    // shared-secret substream) is not its managing access's to narrow.
    if (namedRegionGrant(this, canonicalId) === true) return own;
    const [storeId] = storeDataUtils.parseStoreIdAndStoreItemId(canonicalId);
    const ownFullId = storeDataUtils.getFullItemId(storeId, own.streamId);
    if (isInjectedPermission({ streamId: ownFullId, level: own.level } as Permission, this.id)) return own;
    const theirs = await managing._getStreamPermissionLevel(canonicalId);
    return { streamId: own.streamId, level: narrowerLevel(theirs ?? null, own.level) };
  }

  async _getStreamPermissions (fullStreamId: string) {
    const [storeId, storeStreamId] = storeDataUtils.parseStoreIdAndStoreItemId(fullStreamId);

    let currentStream: string | null = (storeStreamId !== '*') ? storeStreamId : null;

    // a parent chain stored with a cycle must not hang the walk
    const visited = new Set<string>();
    while (currentStream != null && !visited.has(currentStream)) {
      visited.add(currentStream);
      const permissions = this.getStreamPermission(storeId, currentStream);
      if (permissions != null) return permissions; // found

      // not found, look for parent
      currentStream = await this._parentIdOf(storeId, currentStream);
    }

    // No entry on the stream nor its ancestors: the store's '*' entry, if any.
    // Account streams are safe: account store is not in includedInStarPermissions,
    // so star permissions never expand to it.
    const permissions = this.getStreamPermission(storeId, '*');
    return permissions;
  }

  /** In-store parent id of an in-store stream id (null at a store root or when unknown). */
  async _parentIdOf (storeId: string, streamId: string): Promise<string | null> {
    // A stream id a caller can compute (a CMC channel) names its parent, where
    // the plugin creates it and from where it never moves: taken from the id,
    // so its level is the same whether the stream exists or not (a level read
    // from the store would fall back to `*` for an absent one, and the
    // difference would tell that it exists).
    if (storeId === storeDataUtils.LocalStoreId) {
      const fromId = computableStreamParentId(streamId);
      if (fromId != null) return fromId;
    }
    const mall = await getMall();
    if (storeId === MANAGED_STORE_ID) {
      const parents = await this._managedParents(mall);
      if (parents?.has(streamId)) return parents.get(streamId) ?? null;
      // Not in the tree read (created since, or the read failed): read it.
    }
    const stream = await mall.streams.getOneWithNoChildren(this._userId, streamId, storeId);
    return stream ? (stream.parentId ?? null) : null;
  }

  /**
   * In-store id -> in-store parent id of the account's managed streams
   * (trashed included), read once per object: the managed store has no
   * streams cache, so each step of a permission walk would otherwise read
   * the account's whole managed tree. Same lifetime as `_managedLevelCache`,
   * whose levels are computed from it: the object is dropped from the access
   * cache, in every process, on any stream write of the account
   * (`cache.unsetUserData`), and a per-request object reads it afresh. Null
   * when the read fails (the walk then reads stream by stream).
   */
  async _managedParents (mall: { streams: { get: (userId: string, params: Record<string, unknown>) => Promise<Array<{ children?: unknown[] }>> } }): Promise<Map<string, string | null> | null> {
    this._managedParentsRead ??= (async () => {
      try {
        const roots = await mall.streams.get(this._userId, { id: '*', storeId: MANAGED_STORE_ID, childrenDepth: -1, includeTrashed: true });
        const parents = new Map<string, string | null>();
        type Node = { id?: unknown; children?: unknown };
        const walk = (nodes: unknown, parentId: string | null) => {
          if (!Array.isArray(nodes)) return;
          for (const node of nodes as Node[]) {
            if (typeof node?.id !== 'string') continue;
            const inStoreId = storeDataUtils.parseStoreIdAndStoreItemId(node.id)[1];
            parents.set(inStoreId, parentId);
            walk(node.children, inStoreId);
          }
        };
        // The answer is the store's root pseudo-stream holding the top streams.
        for (const root of roots) walk(root.children, null);
        return parents;
      } catch {
        this._managedParentsRead = null; // tried again by the next walk
        return null;
      }
    })();
    return await this._managedParentsRead;
  }

  /**
   * The level entry this access holds on a managed stream (canonical id), or
   * null when it holds none:
   *   - platform access: its stored permissions (normal walk in the store);
   *   - personal access: the user-policy level;
   *   - any other access: the narrower of its own grant (normal walk in the
   *     store; `*` never expands to it) and the user-policy level, none when
   *     either is missing.
   * Cached per user-policy revision: the policy can change while this
   * object stays in the access cache.
   */
  async _managedStoreLevel (canonicalId: string): Promise<StorePermissionEntry | null> {
    const revision = managedStorePolicy.policyRevision();
    // Taken before the first `await` (see `_streamEntry`).
    const levels = this._managedLevelCache;
    const managing = this._managing;
    const cached = levels[canonicalId];
    if (cached != null && cached.revision === revision) return cached.entry;

    let entry: StorePermissionEntry | null = null;
    if (this.isPlatformAccess()) {
      entry = this._streamByStorePermissionsMap == null ? null : (await this._getStreamPermissions(canonicalId)) ?? null;
    } else {
      const [, inStoreId] = storeDataUtils.parseStoreIdAndStoreItemId(canonicalId);
      const policy = await managedStorePolicy.userPolicyLevel(this._userId, canonicalId,
        (id: string) => this._parentIdOf(MANAGED_STORE_ID, id));
      if (this.isPersonal()) {
        entry = policy == null ? null : { streamId: inStoreId, level: policy };
      } else {
        const own: StorePermissionEntry | null = this._streamByStorePermissionsMap == null
          ? null
          : (await this._getStreamPermissions(canonicalId)) ?? null;
        if (own != null && policy != null) {
          entry = { streamId: own.streamId, level: own.level == null ? null : narrowerLevel(policy, own.level) };
        }
      }
    }
    // Limited by a managing access (a platform child of its platform root
    // included): met with its level here too.
    if (entry != null && entry.level != null && managing != null) {
      const theirs = (await managing._managedStoreLevel(canonicalId))?.level ?? null;
      entry = { streamId: entry.streamId, level: narrowerLevel(theirs, entry.level) };
    }
    levels[canonicalId] = { revision, entry };
    return entry;
  }

  /**
   * Whether this access may give a child this feature permission: when it is
   * not restricted on the feature itself (for `selfAudit`: carries no setting
   * for it), or the child asks the setting it carries (for `selfAudit`, also
   * `forbidden`, which only narrows the child). Undefined (read as a
   * refusal) for a feature not handled here.
   */
  _canCreateAccessWithFeaturePermission (featurePermission: FeaturePermission) {
    if (featurePermission.feature === 'selfRevoke') {
      // true if this access canSelfRevoke or if requested setting is identical to this access
      return this._canSelfRevoke() || featurePermission.setting === this.featurePermissionsMap.selfRevoke.setting;
    }
    if (featurePermission.feature === 'secretSharing') {
      // Same rule as selfRevoke: hand it down if we hold it ourselves, or if the
      // child is asking for exactly the setting we already carry. Without this
      // branch the function returns undefined and canCreateAccess refuses an
      // access that merely wants to restrict its child.
      return this.canCreateSharedSecrets() ||
        featurePermission.setting === this._featureSetting('secretSharing');
    }
    if (featurePermission.feature === 'webhooks') {
      // Same rule as secretSharing.
      return this.canUseWebhooks() ||
        featurePermission.setting === this._featureSetting('webhooks');
    }
    if (featurePermission.feature === 'accessCreation') {
      // Same rule as secretSharing.
      return this.canCreateAccesses() ||
        featurePermission.setting === this.featurePermissionsMap.accessCreation?.setting;
    }
    if (featurePermission.feature === 'selfAudit') {
      // true if this access has no setting for selfAudit, if the requested
      // setting is identical to this access's, or if it only narrows the
      // child (`forbidden`)
      return this.featurePermissionsMap.selfAudit == null ||
        featurePermission.setting === 'forbidden' ||
        featurePermission.setting === this.featurePermissionsMap.selfAudit.setting;
    }
    if (featurePermission.feature === 'relationshipReach') {
      // Default deny: `forbidden` only narrows the child; `allowed` needs a
      // creator that reaches relationships itself (and anchors the child's
      // scopes, see canManageAsChild).
      return featurePermission.setting === 'forbidden' || this.canReachRelationships();
    }
  }

  /**
   * Whether this access may use the relationship reach methods (roster and
   * reach access). Default DENY, unlike every other feature: true for the
   * personal access, else only for an explicit `relationshipReach: allowed`.
   * Never test this feature with `_featureAllowed`.
   */
  canReachRelationships (): boolean {
    if (this.isPersonal()) return true;
    return this._featureSetting('relationshipReach') === 'allowed';
  }

  /**
   * Whether this access may delete itself: true unless it carries
   * `selfRevoke: forbidden`.
   */
  _canSelfRevoke () {
    if (this.featurePermissionsMap.selfRevoke == null) return true; // default allow
    return this.featurePermissionsMap.selfRevoke.setting !== 'forbidden';
  }

  /**
   * Whether this access may hand secrets over through a one-time shared secret.
   *
   * Default allow, like selfRevoke: a token is only barred when it carries an
   * explicit `secretSharing: forbidden` (always so for a platform access).
   * Publicly exposed tokens are the case this exists for: they should not be
   * able to mint redeemable credentials.
   */
  canCreateSharedSecrets () {
    return this._featureAllowed('secretSharing');
  }

  /**
   * Whether this access may create, update, test webhooks or rotate their
   * secret.
   *
   * Default allow, like secretSharing: only an explicit `webhooks: forbidden`
   * bars it (always so for a platform access). Meant for tokens handed out publicly, which should not be able to
   * make the server call URLs of their choosing.
   */
  canUseWebhooks () {
    return this._featureAllowed('webhooks');
  }

  /**
   * Whether this access may create accesses (and webhooks).
   *
   * Default allow: only an explicit `accessCreation: forbidden` bars it, for
   * tokens that should act on the data and never hand a credential on.
   */
  canCreateAccesses () {
    return this._featureAllowed('accessCreation');
  }

  /** @private Default allow: false only for an explicit `forbidden` setting. */
  _featureAllowed (name: string) {
    return this._featureSetting(name) !== 'forbidden';
  }

  /**
   * @private The setting this access carries for a feature (undefined: none).
   * A platform access carries `webhooks: forbidden` and `secretSharing:
   * forbidden` whatever its row says: webhook rows and secret items live in
   * the account's own storage, listed to its holder.
   */
  _featureSetting (name: string): string | undefined {
    if (this.isPlatformAccess() && PLATFORM_FORBIDDEN_FEATURES.has(name)) return 'forbidden';
    // The map is absent until `loadPermissions` ran (it never runs for a
    // personal access), which reads as nothing forbidden.
    const own = this.featurePermissionsMap?.[name]?.setting;
    const managing = this._managing;
    if (managing == null || own === 'forbidden') return own;
    // Limited by a managing access: a restriction it hands down to what it
    // creates applies to this access too, whenever this access was created;
    // the default-deny reach holds only while the managing access reaches
    // relationships itself. `selfRevoke` and `selfAudit` stay this access's
    // own (see INHERITED_RESTRICTION_FEATURES).
    if ((INHERITED_RESTRICTION_FEATURES as readonly string[]).includes(name) && managing._featureSetting(name) === 'forbidden') return 'forbidden';
    if (name === 'relationshipReach' && own === 'allowed' && !managing.canReachRelationships()) return undefined;
    return own;
  }
}

export default AccessLogic;
export { AccessLogic, WEBHOOKS_FORBIDDEN_MESSAGE, ACCESS_CREATION_FORBIDDEN_MESSAGE };
AccessLogic.PERMISSION_LEVEL_CONTRIBUTE = 'contribute';
AccessLogic.PERMISSION_LEVEL_MANAGE = 'manage';
AccessLogic.PERMISSION_LEVEL_READ = 'read';
AccessLogic.PERMISSION_LEVEL_CREATE_ONLY = 'create-only';

/** The ids of `a`, then those of `b` not in `a`, each once (a new array). */
function unionOf (a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of a) if (!out.includes(id)) out.push(id);
  for (const id of b) if (!out.includes(id)) out.push(id);
  return out;
}

/** Whether the stream id, in any spelling, routes to the account store. */
function isAccountStream (streamId: string) {
  return storeDataUtils.parseStoreIdAndStoreItemId(storeDataUtils.canonicalStreamId(streamId))[0] === storeDataUtils.AccountStoreId;
}

/**
 * Whether level A ranks at or above level B (a rank, not a capability set:
 * `create-only` ranks with `contribute`).
 * @param permissionLevelA - level to challenge
 * @param permissionLevelB  - level
 */
function isHigherOrEqualLevel (permissionLevelA: string, permissionLevelB: string) {
  return (PermissionLevels as Record<string, number>)[permissionLevelA] >= (PermissionLevels as Record<string, number>)[permissionLevelB];
}
function isLowerLevel (permissionLevelA: string, permissionLevelB: string) {
  return !isHigherOrEqualLevel(permissionLevelA, permissionLevelB);
}

/**
 * The most a child granted `childLevel` may hold where its creator holds
 * `ownLevel`. `create-only` writes without reading and `read` reads without
 * writing, so together they leave nothing. A name that is no level (a row
 * written storage-direct) on either side leaves nothing too.
 */
function narrowerLevel (ownLevel: string | null, childLevel: string): string {
  if (ownLevel == null || ownLevel === 'none' || childLevel === 'none') return 'none';
  if (!Object.hasOwn(PermissionLevels, ownLevel) || !Object.hasOwn(PermissionLevels, childLevel)) return 'none';
  if (ownLevel === childLevel) return ownLevel;
  if (ownLevel === 'create-only' || childLevel === 'create-only') {
    const other = ownLevel === 'create-only' ? childLevel : ownLevel;
    return other === 'read' ? 'none' : 'create-only';
  }
  return isLowerLevel(ownLevel, childLevel) ? ownLevel : childLevel;
}
