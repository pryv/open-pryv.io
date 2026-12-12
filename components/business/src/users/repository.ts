/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { usersLocalIndex } from 'storage/src/usersLocalIndex.ts';
import type { Mall } from 'mall/src/types.ts';
import type { Platform } from 'platform/src/Platform.ts';
import type { Sessions } from 'storages/interfaces/baseStorage/Sessions.ts';
import type { PasswordResetRequests } from 'storages/interfaces/baseStorage/PasswordResetRequests.ts';
import type { UserStorage } from 'storages/interfaces/baseStorage/UserStorage.ts';
import type { UserAccountStorage } from 'storages/interfaces/baseStorage/UserAccountStorage.ts';
import type { StoredAccess } from 'storages/interfaces/_shared/domain.ts';
const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const timestamp = require('unix-timestamp');
const { setTimeout } = require('timers/promises');

const User = require('./User.ts').default;
const UserRepositoryOptions = require('./UserRepositoryOptions.ts');
const accountStreams = require('business/src/system-streams/index.ts');
const encryption = require('utils').encryption;
const errors = require('errors').factory;
const { getMall } = require('mall');
const { getPlatform } = require('platform');
const { PiiHasher } = require('platform/src/PiiHasher.ts') as typeof import('platform/src/PiiHasher.ts');
// Breach-scope reverse-index: a personal access is created with the user at
// registration (a distinct site from accesses.create + login), so index it too;
// and a user's index rows are cleaned up (Art.17) when the account is erased.
const { reindexAccessNonFatal, cleanupUserAccessIndexNonFatal, renameAccessIndexOwnerNonFatal } = require('platform/src/accessIndex.ts');
const cache = require('cache').default;
const { pubsub } = require('messages');
const { gatherAccountSeries } = require('business/src/series/namespace.ts');
const { ACCESS_ALIAS_PREFIX, ADDRESS_ALIAS_PREFIX, isAddressAliasShape } = require('./aliasShape.ts') as typeof import('./aliasShape.ts');
const cmc = require('cmc');
const emailsContainer = require('business/src/emails/container.ts');
const emailsConstants = require('business/src/emails/constants.ts');
const { isEmailHeldByAnother } = require('business/src/emails/heldAddress.ts') as typeof import('business/src/emails/heldAddress.ts');
const { coreEventChanged } = require('business/src/notifications/coreEventChanges.ts') as typeof import('business/src/notifications/coreEventChanges.ts');
const { getLogger, getConfig } = require('@pryv/boiler');
const cmcLogger = getLogger('cmc:provisioning');
const logger = getLogger('users:repository');

const crypto = require('crypto');

export { getUsersRepository };

// Per-user account field tracking how many times the username has been changed.
const USERNAME_CHANGE_COUNT_FIELD = 'usernameChangeCount';

// Minted alias = 'r-' (or 'a-', see aliasShape.ts) + 8 chars from an
// unambiguous lowercase-alnum alphabet (no 0/o/1/l/i). Length 10 satisfies
// the username regexp + min length, so aliases route through the
// subdomain/username path unchanged.
const ALIAS_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function generateRandomAlias (prefix: string): string {
  let suffix = '';
  for (let i = 0; i < 8; i++) {
    suffix += ALIAS_ALPHABET[crypto.randomInt(ALIAS_ALPHABET.length)];
  }
  return prefix + suffix;
}

/** What a minted alias is for: the alias of an access, or an address alias of the account. */
export type MintedAliasKind = 'access' | 'address';

// How long reconcileUserCoreMap waits before deleting a row it found stale:
// longer than a registration takes from claiming its row to indexing the user.
const RECONCILE_SETTLE_MS = 10000;

type UserCoreReconcileSummary = {
  deleted: string[];
  healed: string[];
  inFlight: string[];
  conflicts: Array<{ username: string; coreId: string }>;
  scanned: number;
  skippedOtherCore: number;
  /** Unique and indexed platform rows owned by the stale names, deleted (or, dry run, to delete). */
  platformRowsReleased: number;
  refusedEmptyLocal?: boolean;
};

// Unfinished registrations (reconcileUnfinishedRegistrations).
const UNFINISHED_REGISTRATION_TRIGGER = 'unfinished-registration';
const UNFINISHED_GRACE_SECONDS = 24 * 3600;
const UNFINISHED_SETTLE_MS = 60000;
// Below this settle delay an indexed account with no account field (no age
// signal) is not repaired.
const UNFINISHED_MIN_SETTLE_NO_FIELD_MS = 60000;
// From this many indexed accounts with no password, when they are more than
// half of the index, the summary flags the storage as suspect.
const UNFINISHED_SUSPECT_MIN = 3;

/** Whole seconds since `time` (seconds, as the account store keeps it); null for none. */
function ageInSeconds (time: number | null): number | null {
  return time == null ? null : Math.max(0, Math.round(timestamp.now() - time));
}

/** Account-store rows under an id the users index lacks (engine capability, PostgreSQL). */
type AccountStoreOrphanCounts = {
  userId: string;
  accountFields: number;
  passwords: number;
  storeKeyValues: number;
  newestFieldTime: number | null;
};
/** Why an account-store orphan is not repaired ("resolve by hand"). */
export type AccountStoreOrphanReason = 'has-password' | 'has-store-key-values' | 'holds-data' | 'erasure-record' | 'recent' | 'indexed';
export type AccountStoreOrphanReport = AccountStoreOrphanCounts & {
  /** Age of the newest account field in seconds, null when none. */
  newestFieldAgeSeconds: number | null;
  repairable: boolean;
  reason?: AccountStoreOrphanReason;
  cleared?: boolean;
};
/** State of an indexed account with no password. */
export type NoPasswordStatus = 'repairable' | 'repaired' | 'not-named' | 'holds-data' | 'erasure-record' | 'recent' | 'no-age-signal' | 'in-flight' | 'gone' | 'failed';
export type NoPasswordAccountReport = {
  userId: string;
  username: string;
  accountFields: number;
  newestFieldAgeSeconds: number | null;
  status: NoPasswordStatus;
};
export type UnfinishedRegistrationsOptions = {
  /** Delete; otherwise report only. */
  apply?: boolean;
  /** The indexed accounts with no password that may be erased (only these). */
  userIds?: string[];
  /** Minimum age of the newest account field (seconds, default 24 h). */
  graceSeconds?: number;
  /** Delay between the first look and the second (default 60 s). */
  settleMs?: number;
  forceEmptyLocal?: boolean;
};
export type UnfinishedRegistrationsSummary = {
  applied: boolean;
  graceSeconds: number;
  settleMs: number;
  /** False when the engine has no account-store listing (SQLite: the files go with the user directory). */
  accountStoreChecked: boolean;
  accountStoreOrphans: AccountStoreOrphanReport[];
  noPassword: NoPasswordAccountReport[];
  /** Ids given in `userIds` that are not an indexed account with no password. */
  namedNotCandidates: string[];
  /** Accounts in the users index. */
  indexedAccounts: number;
  /**
   * Most of the index has no password (at least `UNFINISHED_SUSPECT_MIN`):
   * more likely unreadable account storage (a wrong storage path or
   * --config) than failed registrations.
   */
  mostIndexWithoutPassword: boolean;
  refusedEmptyLocal?: boolean;
};

// CMC retry rows left by an erasure (reconcileCmcRetryOrphans).
const CMC_RETRY_EVENT_TYPE = 'cmc-internal/retry-cmc';
/** CMC retry rows under an id the users index lacks (engine capability, PostgreSQL). */
type EventTypeOrphanCounts = { userId: string; events: number; otherEvents: number; accountStoreRows: number };
/** Why an id's CMC retry rows are not deleted ("resolve by hand"). */
export type CmcRetryOrphanReason = 'has-account-store' | 'holds-data' | 'erasure-record' | 'indexed';
export type CmcRetryOrphanReport = EventTypeOrphanCounts & {
  repairable: boolean;
  reason?: CmcRetryOrphanReason;
  /** Rows deleted by `apply`. */
  deleted?: number;
};
export type CmcRetryOrphansSummary = {
  applied: boolean;
  /** False when the engine has no such listing (SQLite: the events go with the user directory). */
  checked: boolean;
  orphans: CmcRetryOrphanReport[];
  refusedEmptyLocal?: boolean;
};

type UserData = { id: string; username: string; password?: string; [k: string]: unknown };
/** The storage accounting figures (`account.get` `storageUsed`), account fields written by the core. */
const STORAGE_FIGURE_KEYS = ['dbDocuments', 'attachedFiles'] as const;
type StorageFigureKey = typeof STORAGE_FIGURE_KEYS[number];
export type StorageFigures = Partial<Record<StorageFigureKey, number>>;
/** A step of a username change that did not complete; the change itself stands. */
export type UsernameChangeWarning = { step: string; message: string };
/** `reconcileEmailRows`: `heldBy` (cleartext mode) names the other holders of each held address, with the spelling each holds. */
export type EmailReconcileSummary = {
  scanned: number;
  missing: string[];
  claimed: string[];
  heldElsewhere: string[];
  heldBy: Record<string, Array<{ holder: string; spelling: string }>>;
  failed: string[];
};
type Operation = import('platform/src/Platform.ts').PlatformOperation;

// The unique field of the aliases (platform-only: no account field).
const ALIAS_FIELD = 'alias';

/** `reconcileFieldRows` options. */
export type FieldRowsOptions = {
  /** Write; otherwise report only. */
  apply?: boolean;
  /** Only these accounts (default: every account of the users index). */
  userIds?: string[];
  /** Delay between the first read and the second, before writing (default 10 s). */
  settleMs?: number;
  forceEmptyLocal?: boolean;
};
/** `unique`: an account unique field (the email included); `alias`: an alias of the account. */
export type FieldRowKind = 'unique' | 'indexed' | 'alias';
/** `to-heal`: not written (report, or not reached); `changed`: no longer missing or different after the settle, or the account changed meanwhile (not written); `conflict`: claimed by another account meanwhile; `released`: written, then taken back (account deleted or renamed meanwhile). */
export type FieldRowStatus = 'to-heal' | 'healed' | 'changed' | 'conflict' | 'released';
export type FieldRowReport = { userId: string; username: string; field: string; kind: FieldRowKind; issue: 'missing' | 'different'; status: FieldRowStatus };
/** A unique value of the account another account holds (`heldBy`: holders in storage form, tokens in hashed mode). */
export type FieldRowConflict = { userId: string; username: string; field: string; kind: FieldRowKind; heldBy: string[] };
/** A row the account owns but does not hold (listed, never deleted). */
export type FieldRowStale = { userId: string; username: string; field: string; kind: FieldRowKind };
export type FieldRowsSkipReason = 'gone' | 'erasure-record' | 'other-core';
export type FieldRowsSummary = {
  applied: boolean;
  settleMs: number;
  /** Accounts read (skipped ones apart). */
  accounts: number;
  rows: FieldRowReport[];
  conflicts: FieldRowConflict[];
  stale: FieldRowStale[];
  unreadable: Array<{ userId: string; username: string; reason: string }>;
  skipped: Array<{ userId: string; username: string; reason: FieldRowsSkipReason }>;
  /** Ids given in `userIds` the users index does not hold. */
  unknownUserIds: string[];
  failed: Array<{ userId: string; username: string }>;
  /** Most accounts unreadable (at least `UNFINISHED_SUSPECT_MIN`): nothing written. */
  mostUnreadable: boolean;
  refusedEmptyLocal?: boolean;
};
type PlannedFieldRow = { field: string; kind: FieldRowKind; issue: 'missing' | 'different'; value: string };
type FieldRowsPlanOk = {
  rows: PlannedFieldRow[];
  conflicts: Array<{ field: string; kind: FieldRowKind; heldBy: string[] }>;
  stale: Array<{ field: string; kind: FieldRowKind }>;
};
type FieldRowsPlan = FieldRowsPlanOk | { unreadable: string };

/**
 * Repository of the users
 */
class UsersRepository {
  // Storage-layer plumbing, typed with the storage contracts. All set by
  // init() before any use (definite assignment).
  storageLayer!: { sessions: Sessions; accesses: UserStorage<StoredAccess>; passwordResetRequests?: PasswordResetRequests; [k: string]: unknown };
  sessionsStorage!: Sessions;
  accessStorage!: UserStorage<StoredAccess>;
  mall!: Mall;
  platform!: Platform;
  userAccountStorage!: UserAccountStorage;
  usersIndex!: typeof usersLocalIndex; // set by init()

  async init () {
    this.mall = await getMall();
    this.platform = await getPlatform();
    const storage = require('storage');
    this.storageLayer = await storage.getStorageLayer();
    this.sessionsStorage = this.storageLayer.sessions;
    this.accessStorage = this.storageLayer.accesses;
    this.usersIndex = await storage.getUsersLocalIndex();
    this.userAccountStorage = await storage.getUserAccountStorage();
  }

  /**
   * Every account of the users index, read in full (heavy: tests and
   * maintenance tools). Throws when an indexed account cannot be read.
   */
  async getAll () {
    const usersMap = await this.usersIndex.getAllByUsername();
    const users: UserData[] = [];
    for (const [username, userId] of Object.entries(usersMap)) {
      const user = await this.getUserById(userId);
      if (user == null) {
        throw new Error(`Repository inconsistency: user index lists user with id: "${userId}" and username: "${username}", but cannot get it with getUserById()`);
      }
      users.push(user);
    }
    return users;
  }

  /**
   * Reset everything, used by tests only. `keepUserCollections` leaves the
   * accounts' accesses, profile and webhooks for a caller that resets them
   * itself (and recreates the same accounts).
   */
  async deleteAll (options: { keepUserCollections?: boolean } = {}) {
    const usersMap = await this.usersIndex.getAllByUsername();
    for (const [, userId] of Object.entries(usersMap)) {
      if (!options.keepUserCollections) await this.#removeUserCollections(userId);
      await this.mall.deleteUser(userId);
    }
    await this.usersIndex.deleteAll();
    await this.platform.deleteAll();
  }

  /**
   * `{ id, username }` of every account of the users index (index read only,
   * no account data).
   */
  async getAllUsersIdAndName () {
    const usersMap = await this.usersIndex.getAllByUsername();
    const users: UserData[] = [];
    for (const [username, userId] of Object.entries(usersMap)) {
      users.push({ id: userId, username });
    }
    return users;
  }

  async getUserIdForUsername (username: string) {
    return await this.usersIndex.getUserId(username);
  }

  /**
   * Resolve a name (username or alias) to its account and canonical
   * username, reading the canonical name only when `name` is not it.
   * `isCanonical` tells whether `name` is that username (not an alias).
   */
  async resolveUsername (name: string): Promise<{ userId: string; username: string; isCanonical: boolean } | null> {
    const resolved = await this.usersIndex.resolveName(name);
    if (resolved == null) return null;
    if (resolved.isCanonical) return { userId: resolved.userId, username: name, isCanonical: true };
    const username = await this.usersIndex.getUsername(resolved.userId);
    return { userId: resolved.userId, username: username ?? name, isCanonical: false };
  }

  /** Canonical (primary) username for a userId, never an alias. */
  async getUsernameForUserId (userId: string) {
    return await this.usersIndex.getUsername(userId);
  }

  /** Every alias the account holds: minted access aliases and former usernames. */
  async getAliasesForUserId (userId: string): Promise<string[]> {
    return await this.usersIndex.getAliasesForId(userId);
  }

  /** The account's address aliases (minted for the owner, see aliasShape.ts), held by a grant or not. */
  async getAddressAliasesForUserId (userId: string): Promise<string[]> {
    return (await this.usersIndex.getAliasesForId(userId)).filter(isAddressAliasShape);
  }

  /**
   * Reserve a routable alias for a user. Three coordinated writes:
   *  1. platform unique-field `alias`: atomic cross-core uniqueness claim;
   *  2. local alias index: on-core alias→userId resolution (`getUserId`);
   *  3. name→core mapping, so `alias.domain` routes to the owning core
   *     exactly like the username does (and the embedded DNS of a single
   *     core answers it); claimed, never overwritten (see `#bindAlias`).
   * Generates an `r-` prefixed alias (`a-` for an address alias, see
   * aliasShape.ts) and retries on collision, or on a name the platform
   * routes itself.
   * @returns the reserved alias string.
   */
  async mintAlias (ownerUsername: string, ownerUserId: string, kind: MintedAliasKind = 'access'): Promise<string> {
    const MAX_TRIES = 8;
    const coreId = await this.#aliasOwnerCoreId(ownerUsername);
    const prefix = kind === 'address' ? ADDRESS_ALIAS_PREFIX : ACCESS_ALIAS_PREFIX;
    for (let i = 0; i < MAX_TRIES; i++) {
      const alias = generateRandomAlias(prefix);
      if (typeof this.platform.isUsernameRoutingReserved === 'function' && this.platform.isUsernameRoutingReserved(alias)) { continue; }
      const reserved = await this.platform.setUserUniqueFieldIfNotExists(ownerUsername, 'alias', alias);
      if (!reserved) { continue; } // collision: try another
      if (!await this.#bindAlias(alias, ownerUserId, coreId)) { continue; } // the name routes elsewhere: try another
      return alias;
    }
    throw errors.unexpectedError(new Error('Could not allocate a unique alias after ' + MAX_TRIES + ' attempts.'));
  }

  /**
   * Reserve a SPECIFIC alias value (used by the change-username flow to keep
   * the superseded username routable). Returns true if reserved, false if the
   * value is already taken by another user (an alias, or a name another core
   * hosts).
   */
  async reserveSpecificAlias (ownerUsername: string, ownerUserId: string, aliasValue: string): Promise<boolean> {
    const coreId = await this.#aliasOwnerCoreId(ownerUsername);
    const reserved = await this.platform.setUserUniqueFieldIfNotExists(ownerUsername, 'alias', aliasValue);
    if (!reserved) { return false; }
    return await this.#bindAlias(aliasValue, ownerUserId, coreId);
  }

  /**
   * Reserve again the aliases of a restored account (its minted access
   * aliases and former usernames), which live on this core. Each alias is
   * reserved like {@link reserveSpecificAlias}, the name -> core claim made
   * for this core (the owner's own row may not be restored yet). An alias
   * already indexed for the account is confirmed, not added twice. An alias
   * another account holds meanwhile (as its username or alias, here or on
   * another core) stays with its holder.
   * @returns the aliases not restored.
   */
  async restoreAliases (ownerUsername: string, ownerUserId: string, aliases: string[]): Promise<string[]> {
    const coreId = this.platform.coreId;
    const indexed = new Set(await this.usersIndex.getAliasesForId(ownerUserId));
    const refused: string[] = [];
    for (const alias of new Set(aliases)) {
      const holder = await this.usersIndex.getUserId(alias);
      if (holder != null && holder !== ownerUserId) { refused.push(alias); continue; }
      if (!await this.platform.setUserUniqueFieldIfNotExists(ownerUsername, 'alias', alias)) { refused.push(alias); continue; }
      if (!indexed.has(alias)) {
        if (!await this.#bindAlias(alias, ownerUserId, coreId)) refused.push(alias);
      } else if (!await this.#claimNameForCore(alias, coreId)) {
        refused.push(alias);
      }
    }
    return refused;
  }

  /**
   * The core an alias of `ownerUsername` routes to: the owner's core. On a
   * single core it is this core: registration writes the name -> core row
   * there too, and the embedded DNS answers every name through it.
   */
  async #aliasOwnerCoreId (ownerUsername: string): Promise<string | null> {
    if (this.platform.isSingleCore) { return this.platform.coreId; }
    return await this.platform.getUserCore(ownerUsername);
  }

  /**
   * Bind a reserved alias: claim its name -> core mapping, then
   * index it locally. The claim never overwrites a mapping held for another
   * core (a username or alias there): the alias reservation is then given
   * back and false answered, with nothing bound. A mapping already pointing
   * here (a former username of this account) is confirmed.
   */
  async #bindAlias (alias: string, ownerUserId: string, coreId: string | null): Promise<boolean> {
    if (!await this.#claimNameForCore(alias, coreId)) {
      await this.platform.deleteUserUniqueField('alias', alias);
      return false;
    }
    await this.usersIndex.addAlias(alias, ownerUserId);
    return true;
  }

  /**
   * Point `name` at `coreId`. Multi-core: an atomic claim that never
   * overwrites a row held for another core (false then). Single core: written
   * like registration writes its row (no other core can hold it). A null
   * `coreId` (owner without a core row) claims nothing and answers true.
   */
  async #claimNameForCore (name: string, coreId: string | null): Promise<boolean> {
    if (coreId == null) return true;
    if (this.platform.isSingleCore) {
      await this.platform.setUserCore(name, coreId);
      return true;
    }
    return await this.platform.setUserCoreIfNotExists(name, coreId);
  }

  /**
   * Release an alias previously reserved with {@link mintAlias}: reverses all
   * three writes. No-op-safe for missing rows. Releases nothing unless the name
   * resolves, on this core, to `ownerUserId` as one of its aliases: never
   * another user's username or alias, never a name nobody reserved.
   */
  async releaseAlias (alias: string, ownerUserId: string): Promise<void> {
    const aliases = await this.usersIndex.getAliasesForId(ownerUserId);
    if (!aliases.includes(alias)) return;
    await this.platform.deleteUserUniqueField('alias', alias);
    await this.usersIndex.deleteAlias(alias, ownerUserId);
    await this.platform.deleteUserCore(alias);
  }

  /**
   * Change a user's canonical username from `oldUsername` to `newUsername`,
   * keeping every access issued under the old name working by demoting the old
   * name to a (non-`r-`) alias.
   *
   * Cross-store transactions are not available, so the writes are ordered so
   * that every one which can refuse runs before any that cannot, and a refusal
   * undoes only what this call wrote:
   *  1. name -> core claim of the new name (multi-core: atomic, never
   *     overwrites another core's row);
   *  2. platform `alias` reservation of the old name, owned by the new name:
   *     the old name is held before anything releases it, and of two
   *     concurrent changes of this account to different names only one gets
   *     it (the owners differ);
   *  3. the old name indexed locally as an alias of the account;
   *  4. local users index rename: the atomic gate against another account of
   *     this core holding the new name (primary key), and against a
   *     concurrent change to the same name (only one finds the old row);
   *  5. the new name must not be an alias on this core (another account's,
   *     or a former username of this one);
   *  6. change counter, then the writes that cannot refuse: platform rows
   *     re-keyed (`username` self-row, email and alias rows re-owned, indexed
   *     fields moved), breach-scope index rows moved, the former name's
   *     password reset requests destroyed, `username` account field.
   * Caller is responsible for limit + format + reserved-word validation and
   * gives the friendly "taken" answer first; the gates above are the backstop.
   */
  async changeUsername (userId: string, oldUsername: string, newUsername: string, accessId: string): Promise<UsernameChangeWarning[]> {
    const warnings: UsernameChangeWarning[] = [];
    const coreId = await this.#aliasOwnerCoreId(oldUsername);
    const taken = () => errors.itemAlreadyExists('user', { username: newUsername });
    const undo: Array<() => Promise<unknown>> = [];
    const refuse = async (err: Error): Promise<Error> => {
      for (const step of undo.reverse()) {
        try {
          await step();
        } catch (undoErr) {
          logger.warn(`username change refused: rollback step failed for "${oldUsername}"`, undoErr);
        }
      }
      return err;
    };

    // 1. Claim the new name for this core, atomically: renameUser below
    //    OVERWRITES platform rows, so without this a rename to a name hosted
    //    on another core would repoint the victim's routing. A row pointing
    //    here already (the name of another account of this core) also
    //    answers true: the local gates below refuse that case. Given back on
    //    refusal unless an account of this core holds the name.
    if (coreId != null) {
      if (!await this.#claimNameForCore(newUsername, coreId)) { throw taken(); }
      undo.push(async () => {
        if (!(await this.usersIndex.usernameExists(newUsername))) await this.platform.deleteUserCore(newUsername);
      });
    }

    // 2. Hold the old name as an alias before its `username` row is released.
    if (!await this.platform.setUserUniqueFieldIfNotExists(newUsername, 'alias', oldUsername)) {
      throw await refuse(errors.invalidOperation('The current username cannot be kept as an alias: another username change of this account may be in progress, retry later.'));
    }
    undo.push(async () => await this.platform.deleteUserUniqueField('alias', oldUsername));

    // 3. Index it locally. Already indexed for this account: a change to the
    //    same name running concurrently (step 4 decides which one goes on).
    const isIndexed = async () => (await this.usersIndex.getAliasesForId(userId)).includes(oldUsername);
    if (!await isIndexed()) {
      let added = true;
      try {
        await this.usersIndex.addAlias(oldUsername, userId);
      } catch (err) {
        // Indexed meanwhile by that same-name change: go on, step 4 decides.
        if (!await isIndexed()) throw await refuse(errors.unexpectedError(err as Error));
        added = false;
      }
      if (added) undo.push(async () => await this.usersIndex.deleteAlias(oldUsername, userId));
    }

    // 4. Local index rename.
    let renamed: boolean;
    try {
      renamed = await this.usersIndex.renameUser(oldUsername, newUsername);
    } catch (err) {
      const holder = await this.usersIndex.getUserId(newUsername);
      throw await refuse(holder != null && holder !== userId ? taken() : errors.unexpectedError(err as Error));
    }
    if (!renamed) {
      // Another change of this account renamed it first: everything above is
      // shared with it, so nothing is undone.
      throw errors.invalidOperation('Another username change of this account was applied meanwhile.');
    }
    undo.push(async () => await this.usersIndex.renameUser(newUsername, oldUsername));

    // 5. An account of this core holding the new name as an alias (a former
    //    username, of this account too) keeps it.
    const aliasHolder = await this.usersIndex.getUserIdForAlias(newUsername);
    if (aliasHolder != null) { throw await refuse(taken()); }

    // 6. Record the change (right after the gate: a change of this account
    //    can only start from the new name now, and reads the count after it).
    //    These writes refuse nothing, but a storage failure can still stop
    //    them: the step reached is undone, then every step above, so the
    //    account is left whole under its former name.
    let step = 'change counter';
    try {
      const count = await this.getUsernameChangeCount(userId);
      await this.userAccountStorage.setAccountField(userId, USERNAME_CHANGE_COUNT_FIELD, count + 1, accessId);
      undo.push(async () => await this.userAccountStorage.setAccountField(userId, USERNAME_CHANGE_COUNT_FIELD, count, accessId));

      step = 'platform rows';
      // Re-keying back moves whatever was re-keyed (a partial pass included).
      undo.push(async () => await this.platform.renameUser(newUsername, oldUsername));
      await this.platform.renameUser(oldUsername, newUsername);
      // The breach-scope index names the owner of each access: move its rows
      // too, or they would be resolved to a later holder of the former name.
      if (!await renameAccessIndexOwnerNonFatal(this.platform, oldUsername, newUsername)) {
        warnings.push({ step: 'access-index', message: 'The breach-scope index rows of the accesses still name the former username (repaired by the access-index resync).' });
      }
      undo.push(async () => await renameAccessIndexOwnerNonFatal(this.platform, newUsername, oldUsername));

      // Reset requests are keyed by username and the former name can no longer
      // consume them: drop them, so none survives to a later holder of the name.
      step = 'password reset requests';
      await this.#destroyResetRequests([oldUsername]);

      // System-Streams username account field (mirrors registration's write;
      // `username` is not in the editable-field map used by updateOne).
      step = 'username account field';
      await this.userAccountStorage.setAccountField(userId, 'username', newUsername, accessId);
    } catch (err) {
      logger.error(`username change of "${oldUsername}" failed at the ${step} step, undoing it`, err);
      const failure = await refuse(errors.unexpectedError(err as Error));
      cache.unsetUser(newUsername);
      cache.unsetUser(oldUsername);
      throw failure;
    }
    // Bust the former name again: a resolution that read it as the canonical
    // username before the rename and cached it after the first bust would
    // otherwise keep reporting it until the entry ages out.
    cache.unsetUser(oldUsername);

    // HF series are keyed by the username: bring them under the new one. The
    // HF workers first forget the series credentials they cached for the
    // former name, which would write under it again.
    pubsub.series.emit(pubsub.SERIES_USERNAME_CHANGED, { username: oldUsername, newUsername });
    if (!await this.#gatherSeriesNonFatal(userId, newUsername)) {
      warnings.push({ step: 'hf-series', message: 'The HF series stored under a former username could not be moved under the new one (they are moved at the next username change, or by the operator with bin/gather-former-series.js).' });
    }
    return warnings;
  }

  /**
   * {@link gatherAccountSeries} on the configured series storage. A failure
   * is logged, not raised: the account is renamed already, and the points
   * left under a former name are still erased with the account and gathered
   * again at its next username change.
   */
  async #gatherSeriesNonFatal (userId: string, username: string): Promise<boolean> {
    const conn = require('storages').seriesConnection;
    if (conn == null) return true;
    try {
      await gatherAccountSeries(conn, this.usersIndex, userId, username);
      return true;
    } catch (err) {
      logger.error(`username change: the HF series of the former names could not be moved under "${username}"`, err);
      return false;
    }
  }

  /** Number of username changes already performed (0 if never). */
  async getUsernameChangeCount (userId: string): Promise<number> {
    return Number(await this.userAccountStorage.getAccountField(userId, USERNAME_CHANGE_COUNT_FIELD)) || 0;
  }

  async getUserById (userId: string) {
    const userAccountStreamsIds = Object.keys(accountStreams.accountMap);
    const query = {
      state: 'all',
      streams: [
        {
          any: userAccountStreamsIds
        }
      ]
    };
    const userAccountEvents = await this.mall.events.get(userId, query);
    const username = await this.usersIndex.getUsername(userId);
    // convert events to the account info structure
    if (userAccountEvents.length === 0) {
      return null;
    }
    if (username == null) {
      // Transient state: index entry already deleted (deleteOne removes it
      // first) but mall data not yet removed.  Return null: the deletion
      // will finish momentarily.
      // Note: a truly stalled partial deletion would leave orphan events
      // with no index entry.  These can be detected by scanning mall user
      // collections that have no matching usersIndex entry (an admin task,
      // not something getUserById should enforce).
      return null;
    }
    const user = new User({
      id: userId,
      username,
      events: userAccountEvents
    });
    return user;
  }

  async usernameExists (username: string) {
    return await this.usersIndex.usernameExists(username);
  }

  /**
   * Platform-wide username existence: true when the name is held on THIS core
   * (local index, aliases included) OR, on a multi-core platform, on ANY other
   * core (via the shared `user-core/` mapping). Single-core reduces to the
   * local check by construction (the platform arm is gated on `!isSingleCore`),
   * so single-core behaviour is byte-identical to {@link usernameExists}.
   *
   * Use this for "is this name free to register anywhere on the platform"
   * questions (check_username, registration validation, the reservation
   * endpoint, change-username availability). Keep {@link usernameExists} for
   * local-data questions ("does THIS core host the user"): notably
   * {@link insertOne}'s guard MUST stay per-core, because registration has
   * already claimed this name's `user-core/` row by the time insertOne runs, so
   * a platform-wide check there would reject every legitimate registration.
   */
  async usernameExistsOnPlatform (username: string): Promise<boolean> {
    if (await this.usersIndex.usernameExists(username)) return true;
    if (this.platform.isSingleCore) return false;
    return (await this.platform.getUserCore(username)) != null;
  }

  async getUserByUsername (username: string) {
    const userId = await this.getUserIdForUsername(username);
    if (userId) {
      const user = await this.getUserById(userId);
      return user;
    }
    return null;
  }

  async getStorageUsedByUserId (userId: string) {
    return {
      dbDocuments: (await this.getOnePropertyValue(userId, 'dbDocuments')) || 0,
      attachedFiles: (await this.getOnePropertyValue(userId, 'attachedFiles')) || 0
    };
  }

  /**
   * Write the storage accounting figures given (`dbDocuments`,
   * `attachedFiles`), each only when it differs from the stored one (an
   * absent field differs), and tell the account's scoped listeners of each
   * figure written (no coarse signal: the caller sends its own when it has
   * one). A figure not given is not touched. Returns the keys written.
   */
  async setStorageUsed (userId: string, figures: StorageFigures): Promise<string[]> {
    const written: string[] = [];
    for (const key of STORAGE_FIGURE_KEYS) {
      const figure = figures[key];
      if (figure == null) continue;
      if (await this.writeStorageFigure(userId, key, await this.getOnePropertyValue(userId, key), figure)) written.push(key);
    }
    return written;
  }

  /**
   * Move `attachedFiles` by `deltaBytes` (never below 0), as a write of the
   * figure through {@link setStorageUsed}: written and notified only when it
   * changes. A zero delta reads nothing. Returns whether it was written.
   */
  async adjustAttachedFiles (userId: string, deltaBytes: number): Promise<boolean> {
    if (!Number.isFinite(deltaBytes) || deltaBytes === 0) return false;
    const stored = await this.getOnePropertyValue(userId, 'attachedFiles');
    const current = typeof stored === 'number' ? stored : 0;
    const figure = Math.max(0, current + deltaBytes);
    if (figure === current) return false;
    return await this.writeStorageFigure(userId, 'attachedFiles', stored, figure);
  }

  private async writeStorageFigure (userId: string, key: StorageFigureKey, stored: unknown, figure: number): Promise<boolean> {
    if (stored === figure) return false;
    await this.updateOne({ id: userId }, { [key]: figure }, UserRepositoryOptions.SYSTEM_USER_ACCESS_ID);
    coreEventChanged(userId, { id: key });
    return true;
  }

  async getOnePropertyValue (userId: string, propertyKey: string) {
    const query = {
      limit: 1,
      state: 'all',
      streams: [
        {
          any: [
            accountStreams.toStreamId(propertyKey)
          ]
        }
      ]
    };
    const userAccountEvents = await this.mall.events.get(userId, query);
    if (!userAccountEvents || !userAccountEvents[0]) { return null; }
    return userAccountEvents[0].content;
  }

  async createSessionForUser (username: string, appId: string, userId?: string) {
    return await fromCallback((cb: (err: Error | null, value?: unknown) => void) => this.sessionsStorage.generate({ username, appId, userId }, {}, cb));
  }

  async createPersonalAccessForUser (userId: string, token: string, appId: string) {
    const accessData = {
      token,
      name: appId,
      type: UserRepositoryOptions.ACCESS_TYPE_PERSONAL,
      created: timestamp.now(),
      createdBy: UserRepositoryOptions.SYSTEM_USER_ACCESS_ID,
      modified: timestamp.now(),
      modifiedBy: UserRepositoryOptions.SYSTEM_USER_ACCESS_ID
    };
    return await fromCallback((cb: (err: Error | null, value?: unknown) => void) => this.accessStorage.insertOne({ id: userId }, accessData, cb));
  }

  validateAllStorageObjectsInitialized () {
    if (this.accessStorage == null || this.sessionsStorage == null) {
      throw new Error('Please initialize the user repository with all dependencies.');
    }
    return true;
  }

  async insertOne (user: UserData, withSession = false) {
    // Create the User at a Platform Level
    const operations: Operation[] = [];
    for (const key of accountStreams.indexedFieldNames) {
      // use default value is null;
      // Built-in (`:_system:`) and custom (`:system:`) fields alike.
      const value = user[key] != null
        ? user[key]
        : accountStreams.accountMap[accountStreams.toStreamId(key)]?.default;
      if (value != null) {
        operations.push({
          action: 'create',
          key,
          // Indexed account-field values are strings (system-streams config).
          value: value as string,
          isUnique: accountStreams.uniqueFieldNames.includes(key),
          isActive: true
        });
      }
    }
    // check locally for username. MUST stay per-core (usersIndex, not the
    // platform-wide check): validateRegistration has already claimed this
    // name's `user-core/` row for this core by the time insertOne runs, so a
    // platform-wide check here would reject every legitimate registration.
    if (await this.usersIndex.usernameExists(user.username)) {
      // gather eventual other uniqueness conflicts
      const eventualPlatformUniquenessErrors = await this.platform.checkUpdateOperationUniqueness(user.username, operations);
      const uniquenessError = errors.itemAlreadyExists('user', eventualPlatformUniquenessErrors);
      uniquenessError.data.username = user.username;
      // Registration reserved this attempt's values before the name was
      // found taken here: give them back. Nothing else was written, so
      // nothing else is undone (the winner's rows are kept).
      try {
        await this.releaseAttemptUniqueValues(user, await this.usersIndex.getUserId(user.username));
      } catch (cleanupErr) {
        logger.warn(`user creation refused: unique values cleanup failed for "${user.username}"`, cleanupErr);
      }
      throw uniquenessError;
    }
    // A user id is never shared between accounts (not every engine enforces it
    // on the index): refuse before anything is written.
    if (user.id != null && (await this.usersIndex.getUsername(user.id)) != null) {
      throw errors.itemAlreadyExists('user', { id: user.id });
    }
    // could throw uniqueness errors
    try {
      await this.platform.updateUser(user.username, operations);
    } catch (err) {
      // Nothing local exists yet, but registration already claimed this
      // name's `user-core/` row and its unique fields, and the platform write
      // may have landed some rows before failing: take them back so the name
      // and its values are free to retry (a multi-core claim never overwrites).
      await this.compensateFailedInsert(user);
      throw err;
    }
    try {
      await this.createLocalUserData(user, withSession);
    } catch (err) {
      // Compensation: the platform reservation (unique/indexed fields) was
      // written first (cross-core uniqueness requires it), so a failure on
      // the local side must take it back, along with any partially-created
      // local data. Orphaned platform rows block re-registration of the
      // same unique values and desync platform vs repository.
      await this.compensateFailedInsert(user);
      throw err;
    }
    // Provision the reserved `:_cmc:*` parent tree now, so a new account's
    // first `streams.get` already lists it. Idempotent (already-existing
    // streams are skipped). Non-fatal: a failure here must not fail the
    // registration, and the lazy path (first CMC read, write or grant)
    // still provisions the tree for this account and for accounts created
    // before this ran.
    try {
      await cmc.provisionUserStreams({ mall: this.mall, userId: user.id, logger: cmcLogger });
    } catch (err) {
      cmcLogger.warn('reserved-parent provisioning at user creation failed; the lazy path will retry', {
        userId: user.id,
        error: (err as Error)?.message ?? String(err)
      });
    }
    return user;
  }

  /** @private Local part of insertOne: users index, session and personal access, account fields, password. */
  async createLocalUserData (user: UserData, withSession: boolean) {
    // Hashed before any database work: waiting for a password-check slot
    // must not hold a database connection. Provided directly by
    // system.createUser, else the regular registration.
    const passwordHash = user.passwordHash ? user.passwordHash as string : await encryption.hash(user.password!);
    // No database transaction: these writes go to several stores (sessions,
    // accesses, users index, account storage), none of which could join one,
    // and on SQLite to several files. A failure is undone by insertOne's
    // compensation. Holding a transaction client here would only take a pool
    // connection while each write needs another.
    let createdAccess: { id?: unknown; type?: unknown; created?: unknown; modified?: unknown } | null = null;
    let accessId = UserRepositoryOptions.SYSTEM_USER_ACCESS_ID;
    // The local index first: it refuses a name or id another account holds,
    // before anything is written under that id; and the database refuses rows
    // of an id it does not index (the personal access below included).
    await this.usersIndex.addUser(user.username, user.id);
    if (withSession &&
              this.validateAllStorageObjectsInitialized() &&
              user.appId != null) {
      const token = await this.createSessionForUser(user.username, user.appId as string, user.id) as string;
      const access = await this.createPersonalAccessForUser(user.id, token, user.appId as string) as { id: string; token: string };
      accessId = access?.id;
      user.token = access.token;
      createdAccess = access;
    }
    user.accessId = accessId;
    // Store account fields directly in userAccountStorage (Platform already called above)
    const accountData = (user.getFullAccount as () => Record<string, unknown>)();
    const accountLeavesMap = accountStreams.accountLeavesMap;
    const now = timestamp.now();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- system-streams map entries; typed in the interface-IO follow-up
    for (const [streamId, stream] of Object.entries(accountLeavesMap) as Array<[string, any]>) {
      const fieldName = accountStreams.toFieldName(streamId);
      const value = accountData[fieldName] != null
        ? accountData[fieldName]
        : stream.default;
      if (value != null) {
        await this.userAccountStorage.setAccountField(user.id, fieldName, value, accessId, now);
      }
    }
    // set user password
    await this.userAccountStorage.addPasswordHash(user.id, passwordHash, user.accessId as string);
    // Populate the breach-scope reverse-index AFTER the local writes
    // succeed (so a failed registration can't orphan an index row). Non-fatal.
    if (createdAccess != null) {
      await reindexAccessNonFatal(user.username, createdAccess);
    }
  }

  /**
   * @private Release the unique values a failed registration attempt
   * reserved under its name, while another account (`winnerId`) holds that
   * name: rows under the name's token are then partly the winner's, so a
   * value the winner holds itself (a double-submitted registration, or one of
   * the winner's verified secondary emails, claimed under the same name) is
   * kept. With no winner, every value of the attempt is released.
   */
  async releaseAttemptUniqueValues (user: UserData, winnerId: string | null | undefined) {
    for (const field of accountStreams.uniqueFieldNames) {
      const value = (user as unknown as Record<string, unknown>)[field];
      if (value == null) continue;
      if (winnerId != null && await this.holdsUniqueValue(winnerId, field, String(value))) continue;
      await this.platform.releaseUserUniqueValue(user.username, field, String(value));
    }
  }

  /** @private True when the account holds `value` for unique `field` itself. */
  async holdsUniqueValue (userId: string, field: string, value: string): Promise<boolean> {
    const own = await this.getOnePropertyValue(userId, field);
    if (own != null && String(own) === value) return true;
    if (field !== emailsConstants.UNIQUE_FIELD) return false;
    // A verified secondary address holds its row under the account's name too.
    const entry = await emailsContainer.findRawByValue(userId, value);
    return entry?.content?.status === emailsConstants.STATUS_VERIFIED;
  }

  /**
   * @private Best-effort removal of everything insertOne may have
   * persisted before failing (mirrors deleteOne's order). Cleanup errors
   * are logged, not thrown: the original failure must surface.
   */
  async compensateFailedInsert (user: UserData) {
    // Only undo what this attempt created: if the id already belongs to
    // another account (the insert failed on it), its index row and data are
    // that account's and must not be touched.
    await this.usersIndex.init();
    const indexedName = await this.usersIndex.getUsername(user.id);
    const ownsId = indexedName == null || indexedName === user.username;
    if (!ownsId) {
      logger.warn(`user creation rollback: id already belongs to another account, its data is left untouched (attempted "${user.username}")`);
    }
    const cleanups: Array<[string, () => Promise<unknown>]> = [
      ['usersIndex', async () => { if (ownsId) await this.usersIndex.deleteById(user.id); }],
      ['cache', async () => cache.unsetUser(user.username)],
      // When a concurrent registration of the same name reached the local
      // index (single-core recycles names, so both can get here), the rows
      // under this name's token are partly the winner's: release only the
      // unique values this attempt carried that the winner does not hold
      // itself (a double-submitted registration carries the winner's own
      // values), and leave the indexed fields.
      ['platform', async () => {
        const winnerId = await this.usersIndex.getUserId(user.username);
        if (winnerId != null) return await this.releaseAttemptUniqueValues(user, winnerId);
        // The rows only: the invitation token this attempt claimed is given
        // back by its claimer, whose name must still be on it (a deleted
        // account's tokens stay consumed, without its name). A give-back that
        // fails leaves the token consumed under a name with no account.
        await this.platform.deleteUserRowsByPreHashedUsername(this.platform.hashFor('username', user.username));
      }],
      // Free the name→core claim validateRegistration made for this name, but
      // ONLY if no local user now owns it: a concurrent same-name winner
      // reached the local index, so its routing row must survive. Runs after
      // the usersIndex cleanup above, so this failed registration's own index
      // row (if any) is already gone and the guard reflects the winner alone.
      ['user-core', async () => {
        if (!(await this.usersIndex.usernameExists(user.username))) {
          await this.platform.deleteUserCore(user.username);
        }
      }],
      ['mall', async () => { if (ownsId) await this.mall.deleteUser(user.id); }],
      // The login session and personal access of a registration with a session.
      ['sessions', async () => {
        if (ownsId) await fromCallback((cb: (err: Error | null) => void) => this.sessionsStorage.remove({ userId: user.id }, cb));
      }],
      ['accesses', async () => {
        if (ownsId) await fromCallback((cb: (err: Error | null) => void) => this.accessStorage.removeAll({ id: user.id }, cb));
      }],
      // Last: the cleanups above may open the per-user SQLite files.
      ['userDirectory', async () => {
        if (!ownsId) return;
        // Release the cached SQLite handle on the account file before unlinking it.
        this.userAccountStorage.closeUser?.(user.id);
        await require('storage').userLocalDirectory.deleteUserDirectory(user.id);
      }]
    ];
    for (const [what, cleanup] of cleanups) {
      try {
        await cleanup();
      } catch (cleanupErr) {
        logger.warn(`user creation rollback: ${what} cleanup failed for "${user.username}"`, cleanupErr);
      }
    }
  }

  async updateOne (user: Pick<UserData, 'id'>, update: Partial<UserData>, accessId: string) {
    // change password into hash if it exists
    if (update.password) {
      await this.setUserPassword(user.id, update.password, accessId);
    }
    delete update.password;
    // One write per field, no database transaction: the account fields live
    // in the account store, which has none.
    const modifiedTime = timestamp.now();
    // update all account streams and don't allow additional properties
    for (const [streamIdWithoutPrefix, content] of Object.entries(update)) {
      const query = {
        streams: [
          {
            any: [
              accountStreams.toStreamId(streamIdWithoutPrefix)
            ]
          }
        ]
      };
      const updateFields = {
        content,
        modified: modifiedTime,
        modifiedBy: accessId
      };
      const updated = await this.mall.events.updateMany(user.id, query, { fieldsToSet: updateFields }, null);
      // A field the account never had (created without it, e.g. no email):
      // nothing to update, so write it.
      if ((updated == null || updated.length === 0) && content != null &&
          accountStreams.accountLeavesMap[accountStreams.toStreamId(streamIdWithoutPrefix)] != null) {
        await this.userAccountStorage.setAccountField(user.id, streamIdWithoutPrefix, content, accessId, modifiedTime);
      }
    }
  }

  /**
   * Delete an account: its index entry, platform rows, events, streams,
   * accesses, profile and webhooks. `keepUserCollections` leaves the
   * accesses, profile and webhooks (tests only: a reset that recreates the
   * same account and resets those collections itself).
   */
  async deleteOne (userId: string, username: string | null, options: { keepUserCollections?: boolean } = {}) {
    // Fetch user object BEFORE any deletions: platform.deleteUser needs it
    // for unique field cleanup (e.g. email).
    const user = await this.getUserById(userId);
    // The account's current username wins over the one given: a caller may
    // hold a former name, under which the platform rows are no longer kept.
    username = (await this.usersIndex.getUsername(userId)) ?? username ?? user?.username;
    // Delete index FIRST so that getAll() never lists a user whose data is
    // being deleted.  The reverse race (index gone but events still exist)
    // is handled by getUserById() returning null when username is null.
    await this.usersIndex.init();
    // Enumerate aliases BEFORE deleteById wipes the alias index: needed to
    // release each alias's name→core routing row + evict its cache entry.
    const aliases = await this.usersIndex.getAliasesForId(userId);
    await this.usersIndex.deleteById(userId);
    if (username != null) {
      cache.unsetUser(username);
      // On a multi-core platform a name routed to another core is that core's
      // account now (taken there after an earlier attempt of this deletion
      // freed it, or restored there): its platform rows, all owned by the
      // name, are left to it. This core's data of the account is deleted.
      const otherCore = await this.#otherCoreOf(username);
      if (otherCore != null) {
        logger.warn(`deleting account ${userId}: its username "${username}" is routed to core "${otherCore}", whose account of that name keeps its platform rows ` +
          '(routing, unique and indexed values, access index; also the unique values only this core\'s copy held): only the data of this core is deleted');
      } else {
        await this.platform.deleteUser(username, user);
        // Free the name→core routing rows so the released name (and each alias)
        // reports available again on EVERY core. platform.deleteUser leaves these
        // behind: it matches rows by username, but `user-core/` rows carry no
        // username. Ungated on single-core (registration writes the canonical
        // row there too); no "no local owner" guard needed since the index
        // entry is already gone above.
        await this.#releaseNameRow(username);
      }
      for (const alias of aliases) {
        await this.#releaseNameRow(alias);
        cache.unsetUser(alias);
      }
      // Breach-scope reverse-index cleanup (Art.17). The index is keyed by
      // accessId, so it is not covered by platform.deleteUser (keyed by user);
      // clean it explicitly. Default deletes the user's rows; `keep` mode
      // tombstones them (strip username) so a late breach can still confirm the
      // accessId belonged to a since-erased account. Non-fatal.
      const keepMode = ((await getConfig()).get('audit:onUserDelete') as string) === 'keep';
      // Also under the former names: rows written before they were moved on
      // rename. Not under a name routed to another core (its account's rows).
      for (const name of [username, ...aliases]) {
        if (name === username ? otherCore != null : await this.#otherCoreOf(name) != null) continue;
        await cleanupUserAccessIndexNonFatal(this.platform, name, keepMode);
      }
      // Reset requests are keyed by username: a token issued before the
      // deletion must not apply to a later account of the same name, nor of
      // one of its aliases (a former username is released here too).
      await this.#destroyResetRequests([username, ...aliases]);
    }
    if (!options.keepUserCollections) await this.#removeUserCollections(userId);
    await this.mall.deleteUser(userId);
    // Release the account's external ids (keyed by id, not by name), so the
    // same record can be linked again at once. After the data: a deletion that
    // fails before this point leaves the account with its ids. Non-fatal: rows
    // left by a failure here point at a gone account, which the reconcile
    // releases.
    try {
      const { getExternalIdsService } = await import('../external-ids/service.ts');
      await (await getExternalIdsService()).releaseAllForUser(userId);
    } catch (err) {
      logger.warn('external ids not released on account deletion (the reconcile will): ' + (err instanceof Error ? err.message : String(err)));
    }
    // Keyed by id and sent whatever names this process knows: every process
    // drops the account's cached accesses, streams and name mappings (the
    // index is gone, so they cannot be refilled).
    cache.unsetUserById(userId);
  }

  /**
   * The core another core's routing row sends `name` to, on a multi-core
   * platform; null when the row names this core, when there is none, and on
   * a single core.
   */
  async #otherCoreOf (name: string): Promise<string | null> {
    if (this.platform.isSingleCore) return null;
    const coreId = await this.platform.getUserCore(name);
    return coreId != null && coreId !== this.platform.coreId ? coreId : null;
  }

  /**
   * Remove the name→core row of `name`. On a multi-core platform only while
   * it names this core (an atomic conditional delete): a row naming another
   * core is that core's.
   */
  async #releaseNameRow (name: string): Promise<void> {
    if (this.platform.isSingleCore) {
      await this.platform.deleteUserCore(name);
      return;
    }
    await this.platform.deleteUserCoreIfValue(name, this.platform.coreId);
  }

  /**
   * Removes the account's accesses, profile and webhooks (events and streams
   * go with the mall). The account deletion flow removes them as well; a
   * caller of deleteOne alone would otherwise leave them as rows of a user id
   * no account owns.
   */
  async #removeUserCollections (userId: string): Promise<void> {
    for (const name of ['accesses', 'profile', 'webhooks']) {
      const coll = this.storageLayer?.[name] as { removeAll?: (user: { id: string }, cb: (err: Error | null) => void) => void } | undefined;
      const removeAll = coll?.removeAll;
      if (removeAll == null) continue;
      await fromCallback((cb: (err: Error | null) => void) => removeAll.call(coll, { id: userId }, cb));
    }
  }

  /** Destroys the password reset requests stored under each of `usernames`. */
  async #destroyResetRequests (usernames: string[]): Promise<void> {
    const resets = this.storageLayer.passwordResetRequests;
    if (resets == null) return;
    for (const name of new Set(usernames)) {
      await fromCallback((cb: (err: Error | null) => void) => resets.destroyAllForUser(name, cb));
    }
  }

  async count () {
    const users = await this.usersIndex.getAllByUsername();
    return Object.keys(users).length;
  }

  /**
   * Read-only: this core's names of the address-alias shape (`a-` + 8
   * letters or digits, see aliasShape.ts), from the local users index. A
   * current username of that shape stays the account's username; an alias of
   * that shape is read as an address alias of its account. Run before the
   * first release that mints address aliases, every alias of that shape is a
   * former username (an account renamed earlier), which that release would
   * list, count and let the owner delete as an address alias.
   */
  async scanAddressAliasShape (): Promise<{ usernames: string[]; aliases: Array<{ alias: string; username: string }> }> {
    const byUsername = await this.usersIndex.getAllByUsername(); // { username: userId }
    const usernames: string[] = [];
    const aliases: Array<{ alias: string; username: string }> = [];
    for (const [username, userId] of Object.entries(byUsername)) {
      if (isAddressAliasShape(username)) usernames.push(username);
      for (const alias of await this.usersIndex.getAliasesForId(userId)) {
        if (isAddressAliasShape(alias)) aliases.push({ alias, username });
      }
    }
    return { usernames: usernames.sort(), aliases: aliases.sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0)) };
  }

  /**
   * Reconcile THIS core's slice of the shared name→core (`user-core/`) map with
   * its local user index. Heals the two drift states the platform-wide
   * username check and the routing (the embedded DNS included) are sensitive to:
   *  - STALE self-row (points at THIS core but no local user/alias owns the
   *    name) → delete, so a deleted/never-created name reports free again and
   *    stops falsely reserving itself platform-wide;
   *  - MISSING self-row (a local user/alias has no routing row) → recreate it
   *    (claim-or-confirm), so the live name cannot be hijacked by another core
   *    and stays routable.
   * Rows pointing at OTHER cores are NEVER touched: each core owns only its own
   * slice. It applies on a single core too: the embedded DNS answers every
   * name through these rows, and the aliases and changed usernames of a
   * single core got none before a release that wrote them (one-time repair).
   * Works in both piiModes: local names are hashed to the storage-form token
   * via `platform.hashFor` for comparison, exactly as user-core keys are stored.
   * Idempotent. Healing uses the atomic claim. A registration or an alias mint
   * claims its row BEFORE it writes the local index, so one snapshot cannot
   * tell a name in flight from an abandoned one: a stale row is deleted only
   * if it is still this core's and still unowned after `settleMs` (default
   * 10 s), on a fresh read of both. Rows that came alive in between are
   * reported in `inFlight`. A name registered again in the instant between
   * that second read and the delete can still lose its row; a second run
   * heals it.
   * An empty local index facing self-rows is refused (`refusedEmptyLocal`,
   * nothing written, dry run included) unless `forceEmptyLocal`: it is more
   * likely a lost or wrong index (a partial restore, a wrong --config) than
   * a core whose every account is gone, and deleting would unroute them all.
   * Before a stale row is deleted, the unique and indexed platform rows its
   * name owns are deleted (`platformRowsReleased` counts them, dry run
   * included): what a registration that died before indexing its user left.
   *
   * @param dryRun when true, computes the summary without writing (it settles
   *   too, so the two agree).
   * @returns { deleted, healed, inFlight, conflicts, scanned, skippedOtherCore, platformRowsReleased, refusedEmptyLocal? }:
   *   `deleted`/`healed`/`inFlight` are the affected name TOKENS (storage form;
   *   opaque HMAC in hashed mode). `conflicts` names each local user/alias whose routing row
   *   points at ANOTHER core (owned locally but claimed elsewhere): the tool will
   *   NOT clobber it, so the operator must resolve it by hand. Reported in both
   *   dry-run and apply so the two agree (a conflict is never counted as a heal).
   */
  async reconcileUserCoreMap (dryRun = false, options: { forceEmptyLocal?: boolean; settleMs?: number } = {}): Promise<UserCoreReconcileSummary> {
    const summary: UserCoreReconcileSummary =
      { deleted: [], healed: [], inFlight: [], conflicts: [], scanned: 0, skippedOtherCore: 0, platformRowsReleased: 0 };
    const selfCoreId = this.platform.coreId;
    const settleMs = options.settleMs ?? RECONCILE_SETTLE_MS;

    const { byUsername, ownedTokens } = await this.#ownedNameTokens();

    // (i) find stale self-rows (deleted below, once settled); collect what
    //     is present for the heal pass.
    const allMappings = await this.platform.getAllUserCores(); // { username: token, coreId }
    if (Object.keys(byUsername).length === 0 && options.forceEmptyLocal !== true &&
        allMappings.some(({ coreId }) => coreId === selfCoreId)) {
      summary.scanned = allMappings.length;
      summary.skippedOtherCore = allMappings.filter(({ coreId }) => coreId !== selfCoreId).length;
      summary.refusedEmptyLocal = true;
      return summary;
    }
    const presentSelfTokens = new Set<string>();
    const tokenToCore = new Map<string, string>(); // token -> owning coreId (any core)
    const staleCandidates: string[] = [];
    for (const { username: token, coreId } of allMappings) {
      tokenToCore.set(token, coreId);
      summary.scanned++;
      if (coreId !== selfCoreId) { summary.skippedOtherCore++; continue; }
      presentSelfTokens.add(token);
      if (!ownedTokens.has(token)) staleCandidates.push(token);
    }
    let stale = staleCandidates;
    if (staleCandidates.length > 0 && settleMs > 0) {
      await setTimeout(settleMs);
      const { ownedTokens: ownedNow } = await this.#ownedNameTokens();
      const selfNow = new Set<string>();
      for (const { username: token, coreId } of await this.platform.getAllUserCores()) {
        if (coreId === selfCoreId) selfNow.add(token);
      }
      stale = [];
      for (const token of staleCandidates) {
        if (ownedNow.has(token)) summary.inFlight.push(token);
        else if (selfNow.has(token)) stale.push(token);
        // else: gone, or claimed by another core meanwhile: not ours to touch
      }
    }
    for (const token of stale) {
      // The unique and indexed rows the name still owns (a registration that
      // died before indexing its user) go first, while the routing row keeps
      // other cores off the name: a unique value is answered free only to its
      // owner, so they would stay taken for every other name.
      summary.platformRowsReleased += await this.platform.deleteUserRowsByPreHashedUsername(token, { dryRun });
      if (!dryRun) await this.platform.deleteUserCoreByPreHashedUsername(token);
      summary.deleted.push(token);
    }

    // (ii) recreate missing self-rows for every owned name (claim-or-confirm, so
    //      a name a DIFFERENT core legitimately holds is left alone: a name
    //      genuinely owned locally but claimed elsewhere is a conflict the
    //      operator must resolve, not something to silently overwrite).
    for (const username of Object.keys(byUsername)) {
      const token = this.platform.hashFor('username', username);
      if (presentSelfTokens.has(token)) continue;
      const mappedCore = tokenToCore.get(token);
      if (mappedCore != null && mappedCore !== selfCoreId) {
        // Owned locally but the map routes it elsewhere: a genuine conflict the
        // operator must resolve. Never clobber another core's claim.
        summary.conflicts.push({ username, coreId: mappedCore });
        continue;
      }
      if (!dryRun) {
        const claimed = await this.platform.setUserCoreIfNotExists(username, selfCoreId);
        if (!claimed) {
          // Raced: another core claimed the name between the scan and the claim.
          summary.conflicts.push({ username, coreId: (await this.platform.getUserCore(username)) ?? 'unknown' });
          continue;
        }
      }
      summary.healed.push(token);
    }
    for (const userId of Object.values(byUsername)) {
      for (const alias of await this.usersIndex.getAliasesForId(userId)) {
        const token = this.platform.hashFor('username', alias);
        if (presentSelfTokens.has(token)) continue;
        const mappedCore = tokenToCore.get(token);
        if (mappedCore != null && mappedCore !== selfCoreId) {
          summary.conflicts.push({ username: alias, coreId: mappedCore });
          continue;
        }
        if (!dryRun) {
          const claimed = await this.platform.setUserCoreIfNotExists(alias, selfCoreId);
          if (!claimed) {
            summary.conflicts.push({ username: alias, coreId: (await this.platform.getUserCore(alias)) ?? 'unknown' });
            continue;
          }
        }
        summary.healed.push(token);
      }
    }
    return summary;
  }

  /**
   * The email rows of this core's accounts (`bin/reconcile-user-cores.js
   * --emails`). An account whose stored email has no platform row (one
   * restored with `--user` by a release that wrote none) gets it claimed,
   * never over another holder (`missing`, `claimed` once written); one whose
   * email another account holds is listed (`heldElsewhere`: no password reset
   * or notice is mailed to it until its email is changed; in cleartext mode
   * another spelling of the address counts, as for the mails, and the row is
   * then not claimed). The primary email only; accounts routed to another
   * core are skipped. An account that cannot be read is listed in `failed`,
   * the others are still done. In cleartext mode `heldBy` names, for each
   * account held elsewhere, the other holders and the spelling each holds
   * (two accounts that registered one address in two cases, before the
   * address was compared in any case, are listed against each other).
   */
  async reconcileEmailRows (dryRun = false): Promise<EmailReconcileSummary> {
    const summary: EmailReconcileSummary = { scanned: 0, missing: [], claimed: [], heldElsewhere: [], heldBy: {}, failed: [] };
    const field = emailsConstants.UNIQUE_FIELD;
    if (!accountStreams.uniqueFieldNames.includes(field)) return summary;
    for (const { id, username } of await this.getAllUsersIdAndName()) {
      try {
        const email = await this.getOnePropertyValue(id, field);
        if (typeof email !== 'string' || email === '' || await this.#otherCoreOf(username) != null) continue;
        summary.scanned++;
        const state = await this.#emailRowState(username, email);
        if (state === 'held') {
          summary.heldElsewhere.push(username);
          if (!this.platform.piiModeIsHashed) {
            summary.heldBy[username] = (await this.#emailRowsOfOthers(username, email))
              .map((row) => ({ holder: row.username, spelling: row.value }));
          }
          continue;
        }
        if (state === 'present') continue;
        summary.missing.push(username);
        if (dryRun) continue;
        if (await this.platform.setUserUniqueFieldIfNotExists(username, field, email)) summary.claimed.push(username);
        else summary.heldElsewhere.push(username); // claimed by another account meanwhile
      } catch (err) {
        summary.failed.push(username);
        logger.warn(`email row of user "${username}" not reconciled: ${(err as Error)?.message ?? String(err)}`);
      }
    }
    return summary;
  }

  /**
   * The platform row of an email address of `username`: `held` when another
   * account holds it (in cleartext mode, in any of its spellings), `present`
   * when the account holds it (in cleartext mode its own row may spell the
   * address in another case than the stored one, data written before the
   * any-case uniqueness: that row is the account's address, no second row is
   * claimed), `missing` when nobody does.
   */
  async #emailRowState (username: string, email: string): Promise<'held' | 'present' | 'missing'> {
    const field = emailsConstants.UNIQUE_FIELD;
    if (await isEmailHeldByAnother(this.platform, username, email)) return 'held';
    return (await this.platform.getUniqueValueOwner(field, email)) != null ? 'present' : 'missing';
  }

  /** The email rows of `email` other accounts hold (storage form: owner and spelling). */
  async #emailRowsOfOthers (username: string, email: string): Promise<Array<{ value: string, username: string }>> {
    const field = emailsConstants.UNIQUE_FIELD;
    const own = this.platform.hashFor('username', username);
    return (await this.platform.getUniqueValueRows(field, this.platform.hashFor(field, email)))
      .filter((row) => row.username !== own);
  }

  /**
   * The unique and indexed platform rows of this core's accounts
   * (`bin/reconcile-user-cores.js --fields`), checked against their account
   * stores, the source of truth: what a platform store lost or partly restored
   * is missing. Reports by default; with `apply`:
   *  - a missing unique row (an account unique field, the primary email and
   *    every extra email that is not pending, an alias of the account) is
   *    CLAIMED, never written over another holder: a value another account
   *    holds is a conflict, listed with its holders (storage form) and left;
   *  - a missing indexed row is written, and one holding another value than
   *    the account is written over (the row is keyed by the username, so no
   *    other account's row is touched).
   * A row is written only when a second read after `settleMs` (default 10 s)
   * still finds it missing or different with the same value (an update in
   * flight writes the platform first), and only while the account is still
   * indexed under the same name, with no local erasure record and not routed
   * to another core, checked right before the writes. Checked again right
   * after: an account deleted or renamed meanwhile gets this run's writes
   * under its former name taken back (owner-guarded, never a value an
   * account now holding the name holds itself).
   * Nothing is ever deleted otherwise: rows the account owns but does not
   * hold (`stale`) are listed only. `sso-*` bindings and `_*` rows are
   * neither written nor listed (platform-only). An account whose store cannot
   * be read, or reads empty, is listed in `unreadable` and never healed from;
   * when most accounts are (at least `UNFINISHED_SUSPECT_MIN`), nothing is
   * written (`mostUnreadable`: more likely a wrong storage path or
   * --config). An empty users index facing routing rows of this core is
   * refused (`refusedEmptyLocal`) unless `forceEmptyLocal`. Works in both
   * piiModes (storage form through `Platform`).
   */
  async reconcileFieldRows (options: FieldRowsOptions = {}): Promise<FieldRowsSummary> {
    const apply = options.apply === true;
    const settleMs = options.settleMs ?? RECONCILE_SETTLE_MS;
    const summary: FieldRowsSummary = {
      applied: apply,
      settleMs,
      accounts: 0,
      rows: [],
      conflicts: [],
      stale: [],
      unreadable: [],
      skipped: [],
      unknownUserIds: [],
      failed: [],
      mostUnreadable: false
    };
    const byUsername = await this.usersIndex.getAllByUsername(); // { username: userId }
    if (Object.keys(byUsername).length === 0 && options.forceEmptyLocal !== true &&
        (await this.platform.getAllUserCores()).some(({ coreId }) => coreId === this.platform.coreId)) {
      summary.refusedEmptyLocal = true;
      return summary;
    }
    let accounts = Object.entries(byUsername).map(([username, userId]) => ({ userId, username }));
    if (options.userIds != null && options.userIds.length > 0) {
      const named = new Set(options.userIds);
      accounts = accounts.filter((a) => named.has(a.userId));
      for (const id of named) {
        if (!accounts.some((a) => a.userId === id)) summary.unknownUserIds.push(id);
      }
    }
    const erasures = await (await import('../auth/erasures.ts')).getErasuresLocal();

    // First read of every account.
    const planned: Array<{ userId: string; username: string; plan: FieldRowsPlanOk }> = [];
    for (const { userId, username } of accounts) {
      try {
        const skip = await this.#fieldRowsSkipReason(userId, username, erasures);
        if (skip != null) {
          summary.skipped.push({ userId, username, reason: skip });
          continue;
        }
        summary.accounts++;
        const plan = await this.#fieldRowsPlan(userId, username);
        if ('unreadable' in plan) {
          summary.unreadable.push({ userId, username, reason: plan.unreadable });
          continue;
        }
        for (const c of plan.conflicts) summary.conflicts.push({ userId, username, ...c });
        for (const s of plan.stale) summary.stale.push({ userId, username, ...s });
        for (const r of plan.rows) summary.rows.push({ userId, username, field: r.field, kind: r.kind, issue: r.issue, status: 'to-heal' });
        if (plan.rows.length > 0) planned.push({ userId, username, plan });
      } catch (err) {
        summary.failed.push({ userId, username });
        logger.warn(`platform rows of user "${username}" not reconciled: ${(err as Error)?.message ?? String(err)}`);
      }
    }
    summary.mostUnreadable = summary.unreadable.length >= UNFINISHED_SUSPECT_MIN &&
      summary.unreadable.length * 2 > summary.accounts;
    if (!apply || summary.mostUnreadable || planned.length === 0) return summary;

    if (settleMs > 0) await setTimeout(settleMs);
    for (const { userId, username, plan } of planned) {
      const reports = summary.rows.filter((r) => r.userId === userId);
      const mark = (row: PlannedFieldRow, status: FieldRowStatus) => {
        const report = reports.find((r) => r.field === row.field && r.kind === row.kind && r.issue === row.issue && r.status === 'to-heal');
        if (report != null) report.status = status;
      };
      try {
        // Second read: only what is still missing or different, with the
        // same value, is written.
        let rows = plan.rows;
        if (settleMs > 0) {
          const again = await this.#fieldRowsPlan(userId, username);
          const stillThere = 'unreadable' in again ? [] : again.rows;
          rows = plan.rows.filter((row) => {
            const kept = stillThere.some((r) => r.field === row.field && r.kind === row.kind && r.issue === row.issue && r.value === row.value);
            if (!kept) mark(row, 'changed');
            return kept;
          });
        }
        if (await this.#fieldRowsSkipReason(userId, username, erasures) != null) {
          for (const row of rows) mark(row, 'changed');
          continue;
        }
        const written: PlannedFieldRow[] = [];
        try {
          for (const row of rows) {
            if (row.kind === 'indexed') {
              await this.platform.setUserIndexedField(username, row.field, row.value);
            } else if (!await this.platform.setUserUniqueFieldIfNotExists(username, row.field, row.value)) {
              mark(row, 'conflict');
              summary.conflicts.push({ userId, username, field: row.field, kind: row.kind, heldBy: await this.#uniqueHolders(username, row.field, row.value) });
              continue;
            }
            written.push(row);
            mark(row, 'healed');
          }
        } finally {
          // Deleted or renamed meanwhile (a write that failed midway too):
          // what was written under the former name is taken back.
          if (written.length > 0 && await this.usersIndex.getUsername(userId) !== username) {
            await this.#releaseFieldRows(username, written);
            for (const row of written) {
              const report = reports.find((r) => r.field === row.field && r.kind === row.kind && r.issue === row.issue && r.status === 'healed');
              if (report != null) report.status = 'released';
            }
          }
        }
      } catch (err) {
        summary.failed.push({ userId, username });
        logger.warn(`platform rows of user "${username}" not reconciled: ${(err as Error)?.message ?? String(err)}`);
      }
    }
    return summary;
  }

  /** Why `reconcileFieldRows` leaves an account alone (null: it does not). */
  async #fieldRowsSkipReason (userId: string, username: string, erasures: { get (userId: string): Promise<unknown> }): Promise<FieldRowsSkipReason | null> {
    if (await this.usersIndex.getUsername(userId) !== username) return 'gone';
    if (await erasures.get(userId) != null) return 'erasure-record';
    if (await this.#otherCoreOf(username) != null) return 'other-core';
    return null;
  }

  /**
   * What `reconcileFieldRows` would write for one account (read only): its
   * missing or different rows with the values to write (unique values in
   * plaintext), the unique values other accounts hold, and the rows it owns
   * that its account does not hold.
   */
  async #fieldRowsPlan (userId: string, username: string): Promise<FieldRowsPlan> {
    let user: Record<string, unknown> | null;
    try {
      user = await this.getUserById(userId) as Record<string, unknown> | null;
    } catch (err) {
      return { unreadable: 'account store error: ' + ((err as Error)?.message ?? String(err)) };
    }
    if (user == null) return { unreadable: 'no account field' };
    const platform = this.platform;
    const own = platform.hashFor('username', username);
    const emailField = emailsConstants.UNIQUE_FIELD;
    const uniqueFields: string[] = accountStreams.uniqueFieldNames;
    const indexedFields: string[] = accountStreams.indexedFieldNames;
    const ownRows = await platform.listUserRows(username);
    // Own rows the account holds: `u/<field>/<stored value>` or `i/<field>`.
    const held = new Set<string>();
    const plan: FieldRowsPlanOk = { rows: [], conflicts: [], stale: [] };

    for (const field of uniqueFields) {
      if (field === emailField) continue;
      const raw = user[field];
      if (raw == null || raw === '') continue;
      const value = String(raw);
      const stored = platform.hashFor(field, value);
      held.add('u/' + field + '/' + stored);
      const holders = await platform.getUniqueValueOwners(field, stored);
      const others = holders.filter((h) => h !== own);
      if (others.length > 0) plan.conflicts.push({ field, kind: 'unique', heldBy: others });
      else if (holders.length === 0) plan.rows.push({ field, kind: 'unique', issue: 'missing', value });
    }

    if (uniqueFields.includes(emailField)) {
      const emails: string[] = [];
      const primary = user[emailField];
      if (typeof primary === 'string' && primary !== '') emails.push(primary);
      for (const event of await emailsContainer.getRawEvents(userId) as Array<{ content?: { value?: unknown; status?: unknown } }>) {
        const value = event.content?.value;
        if (typeof value !== 'string' || value === '') continue;
        // A pending address holds no row (claimed when proved): not missing, not stale.
        for (const row of await platform.getUniqueValueRows(emailField, platform.hashFor(emailField, value))) {
          if (row.username === own) held.add('u/' + emailField + '/' + row.value);
        }
        if (event.content?.status === emailsConstants.STATUS_PENDING) continue;
        // One address in two spellings (another case, surrounding spaces) is claimed once.
        if (!emails.some((e) => PiiHasher.normalize(emailField, e) === PiiHasher.normalize(emailField, value))) emails.push(value);
      }
      for (const email of emails) {
        for (const row of await platform.getUniqueValueRows(emailField, platform.hashFor(emailField, email))) {
          if (row.username === own) held.add('u/' + emailField + '/' + row.value);
        }
        const state = await this.#emailRowState(username, email);
        if (state === 'held') {
          plan.conflicts.push({ field: emailField, kind: 'unique', heldBy: [...new Set((await this.#emailRowsOfOthers(username, email)).map((r) => r.username))] });
        } else if (state === 'missing') {
          plan.rows.push({ field: emailField, kind: 'unique', issue: 'missing', value: email });
        }
      }
    }

    for (const field of indexedFields) {
      if (uniqueFields.includes(field)) continue;
      const raw = user[field];
      if (raw == null) continue;
      held.add('i/' + field);
      const row = ownRows.find((r) => !r.isUnique && r.field === field);
      // Indexed account-field values are strings (system-streams config).
      if (row == null) plan.rows.push({ field, kind: 'indexed', issue: 'missing', value: raw as string });
      else if (String(row.value) !== String(raw)) plan.rows.push({ field, kind: 'indexed', issue: 'different', value: raw as string });
    }

    for (const alias of await this.usersIndex.getAliasesForId(userId)) {
      held.add('u/' + ALIAS_FIELD + '/' + platform.hashFor(ALIAS_FIELD, alias));
      const owner = await platform.getUsersUniqueField(ALIAS_FIELD, alias);
      if (owner == null) plan.rows.push({ field: ALIAS_FIELD, kind: 'alias', issue: 'missing', value: alias });
      else if (owner !== own) plan.conflicts.push({ field: ALIAS_FIELD, kind: 'alias', heldBy: [owner] });
    }

    for (const row of ownRows) {
      // Platform-only rows: internal ones, and third-party sign-in bindings.
      if (row.field.startsWith('_')) continue;
      if (row.field.startsWith('sso-') && !indexedFields.includes(row.field) && !uniqueFields.includes(row.field)) continue;
      // The name's own reservation row (a pre-registration writes one).
      if (row.isUnique && row.field === 'username' && row.value === own) continue;
      if (held.has(row.isUnique ? 'u/' + row.field + '/' + row.value : 'i/' + row.field)) continue;
      plan.stale.push({ field: row.field, kind: row.field === ALIAS_FIELD ? 'alias' : (row.isUnique ? 'unique' : 'indexed') });
    }
    return plan;
  }

  /** The holders (storage form) of a unique value, other than `username`. */
  async #uniqueHolders (username: string, field: string, value: string): Promise<string[]> {
    const own = this.platform.hashFor('username', username);
    return (await this.platform.getUniqueValueOwners(field, this.platform.hashFor(field, value))).filter((h) => h !== own);
  }

  /**
   * Takes back rows `reconcileFieldRows` wrote under `username` for an account
   * deleted or renamed meanwhile. A unique value is released only while
   * `username` owns its row, and kept when an account now holding the name
   * holds it itself; an alias is kept when an account holds it as an alias;
   * an indexed row is deleted only while no account holds the name and the
   * row still holds the value written.
   */
  async #releaseFieldRows (username: string, written: PlannedFieldRow[]): Promise<void> {
    const successorId = (await this.usersIndex.getAllByUsername())[username];
    for (const row of written) {
      try {
        if (row.kind === 'indexed') {
          if (successorId == null && await this.platform.getUserIndexedField(username, row.field) === row.value) {
            await this.platform.deleteUserIndexedField(username, row.field);
          }
        } else if (row.kind === 'alias') {
          const aliasHolder = await this.usersIndex.getUserIdForAlias(row.value);
          if (aliasHolder == null || aliasHolder !== successorId) {
            await this.platform.releaseUserUniqueValue(username, row.field, row.value);
          }
        } else if (successorId == null || !await this.holdsUniqueValue(successorId, row.field, row.value)) {
          await this.platform.releaseUserUniqueValue(username, row.field, row.value);
        }
      } catch (err) {
        logger.warn(`platform row of former name "${username}" not taken back: ${(err as Error)?.message ?? String(err)}`);
      }
    }
  }

  /**
   * What a registration that did not finish left on this core
   * (`bin/reconcile-user-cores.js --registrations`). Reports by default;
   * `apply` deletes only what passes every check, read again just before the
   * deletion:
   *  - account-store rows under an id the users index lacks (engines that
   *    list them: PostgreSQL). Cleared only when the id holds account fields
   *    and nothing else (no password, no store key-value, no row in events,
   *    streams, accesses, profile or webhooks, no erasure record) and its
   *    newest account field is older than the grace. Any other is reported,
   *    to resolve by hand.
   *  - indexed accounts with no password (a death between indexing the user
   *    and writing its password). Erased only when named in `userIds`, still
   *    without a password after the settle delay, holding nothing but
   *    account fields and at most one access (the personal access of a
   *    registration with a session), with no erasure record, and with its
   *    newest account field older than the grace (no account field at all:
   *    only with a settle delay of 60 s or more, the only guard left). Erased
   *    like any account (`Deletion.eraseAccount`: recorded, resumable), which
   *    keeps the platform rows of a name routed to another core.
   * A restore in flight looks like the second case until it writes the
   * password; it holds streams or events, which refuses it. Personal data is
   * never deleted without `apply`, and an indexed account never without its
   * id named. An empty users index facing account-store rows is refused
   * (`refusedEmptyLocal`, nothing written) unless `forceEmptyLocal`.
   */
  async reconcileUnfinishedRegistrations (options: UnfinishedRegistrationsOptions = {}): Promise<UnfinishedRegistrationsSummary> {
    const apply = options.apply === true;
    const graceSeconds = options.graceSeconds ?? UNFINISHED_GRACE_SECONDS;
    const settleMs = options.settleMs ?? UNFINISHED_SETTLE_MS;
    const named = new Set(options.userIds ?? []);
    const listOrphans = this.storageLayer.listAccountStoreOrphans as ((userIds?: string[]) => Promise<AccountStoreOrphanCounts[]>) | undefined;
    const summary: UnfinishedRegistrationsSummary = {
      applied: apply,
      graceSeconds,
      settleMs,
      accountStoreChecked: typeof listOrphans === 'function',
      accountStoreOrphans: [],
      noPassword: [],
      namedNotCandidates: [],
      indexedAccounts: 0,
      mostIndexWithoutPassword: false
    };
    const erasures = await (await import('../auth/erasures.ts')).getErasuresLocal();
    const byUsername = await this.usersIndex.getAllByUsername(); // { username: userId }
    summary.indexedAccounts = Object.keys(byUsername).length;

    // Account-store rows under an id the index lacks.
    const orphans = typeof listOrphans === 'function' ? await listOrphans.call(this.storageLayer) : [];
    if (Object.keys(byUsername).length === 0 && orphans.length > 0 && options.forceEmptyLocal !== true) {
      // More likely a lost index or a wrong --config than accounts nobody holds.
      summary.refusedEmptyLocal = true;
      summary.accountStoreOrphans = orphans.map((o) => ({ ...o, newestFieldAgeSeconds: ageInSeconds(o.newestFieldTime), repairable: false }));
      return summary;
    }
    for (const orphan of orphans) {
      const reason = await this.#accountStoreOrphanReason(orphan, erasures, graceSeconds);
      summary.accountStoreOrphans.push({
        ...orphan,
        newestFieldAgeSeconds: ageInSeconds(orphan.newestFieldTime),
        repairable: reason == null,
        ...(reason != null ? { reason } : {})
      });
    }
    if (apply && typeof listOrphans === 'function') {
      for (const report of summary.accountStoreOrphans) {
        if (!report.repairable) continue;
        // Read again just before the deletion.
        const fresh = (await listOrphans.call(this.storageLayer, [report.userId]))[0];
        if (fresh == null) {
          // Indexed meanwhile, or its rows gone.
          report.repairable = false;
          report.reason = 'indexed';
          continue;
        }
        const reason = await this.#accountStoreOrphanReason(fresh, erasures, graceSeconds);
        if (reason != null) {
          report.repairable = false;
          report.reason = reason;
          continue;
        }
        await this.userAccountStorage._clearAll(report.userId);
        report.cleared = true;
        logger.info(`unfinished registration: account-store rows of unindexed id ${report.userId} cleared ` +
          `(${fresh.accountFields} account fields, trigger ${UNFINISHED_REGISTRATION_TRIGGER})`);
      }
    }

    // Indexed accounts with no password.
    const candidates: NoPasswordAccountReport[] = [];
    for (const [username, userId] of Object.entries(byUsername)) {
      if (await this.userAccountStorage.getPasswordHash(userId) != null) continue;
      candidates.push({ userId, username, accountFields: 0, newestFieldAgeSeconds: null, status: 'repairable' });
    }
    summary.mostIndexWithoutPassword = candidates.length >= UNFINISHED_SUSPECT_MIN &&
      candidates.length * 2 > summary.indexedAccounts;
    for (const id of named) {
      if (!candidates.some((c) => c.userId === id)) summary.namedNotCandidates.push(id);
    }
    for (const c of candidates) await this.#checkNoPasswordAccount(c, erasures, graceSeconds, settleMs);
    if (settleMs > 0 && candidates.some((c) => c.status === 'repairable')) {
      await setTimeout(settleMs);
      for (const c of candidates) {
        if (c.status === 'repairable') await this.#checkNoPasswordAccount(c, erasures, graceSeconds, settleMs);
      }
    }
    if (apply) {
      const { Deletion } = await import('../auth/deletion.ts');
      const deletion = new Deletion(null, this.storageLayer as unknown as ConstructorParameters<typeof Deletion>[1], await getConfig());
      for (const c of candidates) {
        if (c.status !== 'repairable' || !named.has(c.userId)) continue;
        await this.#checkNoPasswordAccount(c, erasures, graceSeconds, settleMs);
        if (c.status !== 'repairable') continue;
        try {
          await deletion.eraseAccount({ id: c.userId, username: c.username }, { teardown: false, trigger: UNFINISHED_REGISTRATION_TRIGGER });
          c.status = 'repaired';
          logger.info(`unfinished registration: indexed account ${c.userId} with no password erased ` +
            `(${c.accountFields} account fields, trigger ${UNFINISHED_REGISTRATION_TRIGGER})`);
        } catch (err) {
          c.status = 'failed';
          logger.error(`unfinished registration: the erasure of account ${c.userId} failed; its record of the erasure in progress stays ` +
            'and a running core completes it (the account auto-deletion sweep resumes unfinished erasures): ' +
            ((err as Error)?.message ?? String(err)));
        }
      }
    }
    for (const c of candidates) {
      if (c.status === 'repairable' && !named.has(c.userId)) c.status = 'not-named';
    }
    summary.noPassword = candidates;
    return summary;
  }

  /**
   * CMC retry rows (`cmc-internal/retry-cmc`) left under an id the users index
   * lacks: written for an account after its erasure by a release that did not
   * yet refuse such writes. Each holds a counterparty's invite URL with its
   * token (sealed by later releases while the row is pending). Lists them; with `apply`, deletes the rows of an id that holds
   * nothing else (no account field, password, other event, stream, access,
   * profile or webhook) and has no erasure record (an erasure under way or
   * stopped owns its rows). The delete re-checks the index, the erasure record
   * and the account store in the same statement.
   * Never run automatically: a damaged or partially restored users index makes
   * live accounts look erased, hence the empty-index refusal
   * (`refusedEmptyLocal`, nothing written) unless `forceEmptyLocal`, and the
   * "holds nothing else" condition. PostgreSQL only (`checked: false`
   * elsewhere).
   */
  async reconcileCmcRetryOrphans (options: { apply?: boolean, forceEmptyLocal?: boolean } = {}): Promise<CmcRetryOrphansSummary> {
    const apply = options.apply === true;
    const sl = this.storageLayer as unknown as {
      listEventTypeOrphans?: (type: string, userIds?: string[]) => Promise<EventTypeOrphanCounts[]>;
      deleteEventTypeOrphanRows?: (type: string, userId: string) => Promise<number>;
    };
    const summary: CmcRetryOrphansSummary = { applied: apply, checked: typeof sl.listEventTypeOrphans === 'function', orphans: [] };
    if (typeof sl.listEventTypeOrphans !== 'function' || typeof sl.deleteEventTypeOrphanRows !== 'function') {
      summary.checked = false;
      return summary;
    }
    const erasures = await (await import('../auth/erasures.ts')).getErasuresLocal();
    const listOrphans = sl.listEventTypeOrphans;
    const deleteRows = sl.deleteEventTypeOrphanRows;
    const orphans = await listOrphans(CMC_RETRY_EVENT_TYPE);
    if (orphans.length > 0 && Object.keys(await this.usersIndex.getAllByUsername()).length === 0 &&
        options.forceEmptyLocal !== true) {
      // More likely a lost index or a wrong --config than erased accounts.
      summary.refusedEmptyLocal = true;
      summary.orphans = orphans.map((o) => ({ ...o, repairable: false }));
      return summary;
    }
    const reasonOf = async (o: EventTypeOrphanCounts): Promise<CmcRetryOrphanReason | null> => {
      // Account fields or a password: an account whose index row is missing, not an erased one.
      if (o.accountStoreRows > 0) return 'has-account-store';
      if (o.otherEvents > 0 || await this.#holdsUserData(o.userId, 0, { skipEvents: true })) return 'holds-data';
      if (await erasures.get(o.userId) != null) return 'erasure-record';
      return null;
    };
    for (const o of orphans) {
      const reason = await reasonOf(o);
      summary.orphans.push({ ...o, repairable: reason == null, ...(reason != null ? { reason } : {}) });
    }
    if (!apply) return summary;
    for (const report of summary.orphans) {
      if (!report.repairable) continue;
      // Read again just before the deletion.
      const fresh = (await listOrphans(CMC_RETRY_EVENT_TYPE, [report.userId]))[0];
      const reason = fresh == null ? 'indexed' : await reasonOf(fresh);
      if (reason != null) {
        report.repairable = false;
        report.reason = reason;
        continue;
      }
      report.deleted = await deleteRows(CMC_RETRY_EVENT_TYPE, report.userId);
      logger.info(`CMC retry rows of unindexed id ${report.userId} deleted: ${report.deleted}`);
    }
    return summary;
  }

  /** Why an account-store orphan may not be cleared; null when it may. */
  async #accountStoreOrphanReason (orphan: AccountStoreOrphanCounts, erasures: { get (userId: string): Promise<unknown> }, graceSeconds: number): Promise<AccountStoreOrphanReason | null> {
    // A completed account whose index row vanished: never cleared here.
    if (orphan.passwords > 0) return 'has-password';
    // A failed registration writes none.
    if (orphan.storeKeyValues > 0) return 'has-store-key-values';
    if (await this.#holdsUserData(orphan.userId, 0)) return 'holds-data';
    // An erasure in progress or stopped owns its rows (its resume completes it).
    if (await erasures.get(orphan.userId) != null) return 'erasure-record';
    if (orphan.newestFieldTime == null || orphan.newestFieldTime > timestamp.now() - graceSeconds) return 'recent';
    return null;
  }

  /**
   * Sets `c.status` (and its account-field count and age) from a fresh read:
   * `repairable` when every check passes (being named is checked by the caller).
   */
  async #checkNoPasswordAccount (c: NoPasswordAccountReport, erasures: { get (userId: string): Promise<unknown> }, graceSeconds: number, settleMs: number): Promise<void> {
    // Still this id under this name: deleted meanwhile (the name possibly
    // registered again by another account), the erasure would reach the
    // platform rows and sessions of whoever holds the name now.
    if (await this.usersIndex.getUsername(c.userId) !== c.username) {
      c.status = 'gone';
      return;
    }
    const fields = await this.userAccountStorage.getAccountFieldsWithMeta(c.userId);
    const times = Object.values(fields).map((f) => f.time);
    const newest = times.length > 0 ? Math.max(...times) : null;
    c.accountFields = times.length;
    c.newestFieldAgeSeconds = ageInSeconds(newest);
    if (await this.userAccountStorage.getPasswordHash(c.userId) != null) {
      c.status = 'in-flight';
    } else if (await this.#holdsUserData(c.userId, 1)) {
      // A registration dies with at most its personal access: anything else
      // is a restore in flight or an account in use.
      c.status = 'holds-data';
    } else if (await erasures.get(c.userId) != null) {
      c.status = 'erasure-record';
    } else if (newest == null) {
      // No age signal on either engine (the index row has no time): the
      // settle delay is the only guard.
      c.status = settleMs >= UNFINISHED_MIN_SETTLE_NO_FIELD_MS ? 'repairable' : 'no-age-signal';
    } else {
      c.status = newest > timestamp.now() - graceSeconds ? 'recent' : 'repairable';
    }
  }

  /**
   * True when the id holds a row in streams, profile, webhooks or events, or
   * more than `maxAccesses` accesses. A collection that cannot be probed
   * counts as holding data: this is the guard that tells a restore in flight
   * from residue.
   */
  async #holdsUserData (userId: string, maxAccesses: number, opts: { skipEvents?: boolean } = {}): Promise<boolean> {
    type CountFn = (user: { id: string }, cb: (err: Error | null, count?: number) => void) => void;
    type CountableLike = { countAll?: CountFn; countAllIncludingDeletions?: CountFn };
    for (const name of ['streams', 'profile', 'webhooks', 'accesses']) {
      const coll = this.storageLayer[name] as CountableLike | undefined;
      // Any row counts, a deletion record included (streams' `countAll`
      // counts live streams only).
      const countAll = coll?.countAllIncludingDeletions ?? coll?.countAll;
      if (countAll == null) return true;
      const count = await fromCallback((cb: (err: Error | null, count?: number) => void) => countAll.call(coll, { id: userId }, cb)) as number;
      if (count > (name === 'accesses' ? maxAccesses : 0)) return true;
    }
    // The caller counted the events itself (by type).
    if (opts.skipEvents === true) return false;
    type EventsExportLike = {
      exportAllStreamed?: (user: { id: string }) => AsyncIterable<unknown>;
      exportAll?: (user: { id: string }, cb: (err: Error | null, items?: unknown[]) => void) => void;
    };
    const events = this.storageLayer.events as EventsExportLike | undefined;
    if (typeof events?.exportAllStreamed === 'function') {
      const iterator = events.exportAllStreamed({ id: userId })[Symbol.asyncIterator]();
      const first = await iterator.next();
      await iterator.return?.();
      return first.done !== true;
    }
    if (typeof events?.exportAll === 'function') {
      const exportAll = events.exportAll;
      const items = await fromCallback((cb: (err: Error | null, items?: unknown[]) => void) => exportAll.call(events, { id: userId }, cb)) as unknown[];
      return items.length > 0;
    }
    return true;
  }

  /**
   * This core's owned name tokens (canonical usernames + aliases) in the SAME
   * storage form as `user-core/` keys (HMAC token in hashed mode).
   */
  async #ownedNameTokens (): Promise<{ byUsername: Record<string, string>; ownedTokens: Set<string> }> {
    const byUsername = await this.usersIndex.getAllByUsername(); // { username: userId }
    const ownedTokens = new Set<string>();
    for (const username of Object.keys(byUsername)) {
      ownedTokens.add(this.platform.hashFor('username', username));
    }
    for (const userId of Object.values(byUsername)) {
      for (const alias of await this.usersIndex.getAliasesForId(userId)) {
        ownedTokens.add(this.platform.hashFor('username', alias));
      }
    }
    return { byUsername, ownedTokens };
  }

  // -------------------- Password Management ------------------- //

  async checkUserPassword (userId: string, password: string) {
    const currentPass = await this.userAccountStorage.getPasswordHash(userId);
    let isValid = false;
    if (currentPass != null) {
      isValid = await encryption.compare(password, currentPass);
    }
    return isValid;
  }

  /**
   * Hashes `password` and adds it as the account's current password
   * (`accessId` as its author, `modifiedTime` as its time when given).
   */
  async setUserPassword (userId: string, password: string, accessId = 'system', modifiedTime?: number) {
    const passwordHash = await encryption.hash(password);
    await this.userAccountStorage.addPasswordHash(userId, passwordHash, accessId, modifiedTime);
  }
}

let usersRepository: UsersRepository | null = null;
let usersRepositoryInitializing = false;

async function getUsersRepository () {
  // eslint-disable-next-line no-unmodified-loop-condition
  while (usersRepositoryInitializing) {
    await setTimeout(100);
  }
  if (usersRepository) return usersRepository;
  usersRepositoryInitializing = true;
  try {
    await accountStreams.init();
    const repository = new UsersRepository();
    await repository.init();
    usersRepository = repository; // only once usable: a failed init is tried again by the next caller
    return repository;
  } finally {
    usersRepositoryInitializing = false;
  }
}
