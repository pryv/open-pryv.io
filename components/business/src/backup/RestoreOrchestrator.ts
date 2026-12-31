/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import type { PlatformDB, PlatformEntry } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { ExternalIdsService, ExternalIdRestoreSummary } from '../external-ids/service.ts';
import type { ErasuresLocalDB, AccountErasureRow } from '../../../../storages/interfaces/baseStorage/ErasuresLocalDB.ts';
import type { RetentionRecord } from '../../../../storages/interfaces/managedStorage/ManagedStorage.ts';
import type { LedgerKv, LedgerKey } from '../erasureLedger/index.ts';
import type { AuditImportResult, AuditChainHead, AuditChainRow } from '../../../../storages/interfaces/auditStorage/auditChain.ts';
import type { RestoredAuditChain } from '../auth/accountAudit.ts';
import { erasureLedgerConfig } from '../erasureLedger/config.ts';
import { ledgerKey, readErasureRecord, writeErasureRecord, erasedAfter, markRestored, mergeErasureLedgerRows, isErasureLedgerEntry, otherKeyRecordCount, otherKeyWarning } from '../erasureLedger/index.ts';
const require = createRequire(import.meta.url);
const { fromCallback, loneSurrogates } = require('utils');
const accountStreams = require('../system-streams/index.ts');
const emailsConstants = require('../emails/constants.ts');
const { isEmailHeldByAnother } = require('../emails/heldAddress.ts') as typeof import('../emails/heldAddress.ts');
const { isSsoBinding } = require('./ssoBindings.ts') as typeof import('./ssoBindings.ts');
const { parseUserRowEntry } = require('storages/interfaces/platformStorage/userRowKey.ts') as typeof import('../../../../storages/interfaces/platformStorage/userRowKey.ts');
type SsoBinding = import('./ssoBindings.ts').SsoBinding;
const timestamp = require('unix-timestamp');
const { seriesNamespace, formerUsernames } = require('../series/namespace.ts');
const { deletedUserMessage } = require('storages/interfaces/backup/chain.ts');
const { storeKeyValuesAsValues } = require('storages/interfaces/baseStorage/UserAccountStorage.ts') as typeof import('../../../../storages/interfaces/baseStorage/UserAccountStorage.ts');
const { importDnsRecordRows, emptyDnsRecordRestoreSummary } = require('platform/src/dnsRecordRows.ts') as typeof import('../../../platform/src/dnsRecordRows.ts');
type DnsRecordRestoreSummary = import('../../../platform/src/dnsRecordRows.ts').DnsRecordRestoreSummary;

// A backup can come from storage the operator does not control: its user ids
// and usernames become local path segments (user directory, series file), so
// each must be one safe file name: letters, digits, `-` and `_`, no dot, no
// separator, 3 to 64 characters. Not the exact grammar of the ids and names
// this server issues: accounts migrated or created by older versions restore
// too, and the per-user paths are checked to stay inside their base anyway.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{3,64}$/;
// The audit storage's id of this core's platform trail is never an account:
// restored under it, an account would read and own that trail.
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts') as { PLATFORM_TRAIL_USER_ID: string };
const { auditChainSummaryOf, claimedHeadState } = require('storages/interfaces/auditStorage/auditChain.ts') as typeof import('../../../../storages/interfaces/auditStorage/auditChain.ts');

function isRestorableUser (entry: { userId?: unknown; username?: unknown } | null | undefined): boolean {
  return entry != null &&
    typeof entry.userId === 'string' && SAFE_SEGMENT_RE.test(entry.userId) && entry.userId !== PLATFORM_TRAIL_USER_ID &&
    typeof entry.username === 'string' && SAFE_SEGMENT_RE.test(entry.username);
}

/** Refuses the whole restore when any user id or username is not a safe path segment. */
function assertRestorableUsers (users: unknown): void {
  if (!Array.isArray(users)) throw new Error('Restore aborted: the backup manifest has no user list');
  const invalid = users.filter((u) => !isRestorableUser(u));
  if (invalid.length > 0) {
    const desc = invalid.map((u) => `${JSON.stringify(u?.username)} (${JSON.stringify(u?.userId)})`).join(', ');
    throw new Error(`Restore aborted: ${invalid.length} user entry(ies) of the backup manifest with an invalid user id or username: ${desc}. Nothing was restored.`);
  }
}

/**
 * Refuses the whole restore when a username the backup names (a manifest
 * entry, the owner of a platform row, a register server mapping) is not one
 * safe segment, or is a name this platform routes itself (`pryv...`, the
 * service hosts of its DNS, the paths it serves, hosted-site names): those
 * rows would route platform names to an account. `where` says which part of
 * the backup. Names that are only in the registration word list are restored
 * (see `_warnListedUsernames`).
 */
function assertRestorableUsernames (usernames: unknown[], isReserved: (name: string) => boolean, where: string): void {
  const invalid = usernames.filter((name) => typeof name !== 'string' || !SAFE_SEGMENT_RE.test(name) || isReserved(name));
  if (invalid.length > 0) {
    const desc = [...new Set(invalid.map((name) => JSON.stringify(name)))].join(', ');
    throw new Error(`Restore aborted: ${invalid.length} ${where} name an invalid or reserved username: ${desc}. Nothing was restored.`);
  }
}

/**
 * Orchestrates restore from a backup archive into the current core.
 * Reads from a BackupReaderLike and writes into StorageLayer, UserAccountStorage,
 * AuditStorage, EventFiles, the series engine, the managed store, the
 * external ids, the users index and PlatformDB (routing, unique and indexed
 * rows, aliases, erasure ledger, DNS records).
 */
class RestoreOrchestrator {
  // Storage handles, modelled by the `*Like` structural interfaces below
  // (the methods this orchestrator actually calls). All set in `init()`.
  storageLayer!: StorageLayerLike;
  usersLocalIndex!: UsersLocalIndexLike;
  userAccountStorage!: UserAccountStorageLike;
  eventFiles!: EventFilesLike;
  platformDB!: PlatformDB;
  auditStorage: AuditStorageLike | null = null;
  seriesConnection: SeriesConnectionLike | null = null;
  /** Links the backed-up external ids again (not set: none restored). */
  externalIds: Pick<ExternalIdsService, 'restoreForUser'> | null = null;
  /** The managed store (`:_managed:`) when this core runs it (not set: managed data is not restored). */
  managedStore: ManagedStoreLike | null = null;
  logger!: Logger;
  /** Replaces the platform's routing-name check when set (tests). */
  isReservedUsername: ((name: string) => boolean) | null = null;
  /** Replaces the platform's word-list check when set (tests). */
  isListedUsername: ((name: string) => boolean) | null = null;
  /** Replaces the users repository that reserves the restored aliases and removes a rolled-back account when set (tests). */
  usersRepository: {
    restoreAliases (username: string, userId: string, aliases: string[]): Promise<string[]>;
    deleteOne (userId: string, username: string): Promise<void>;
  } | null = null;

  /** How long a restore waits for an attachment it does not restore to close (default 10 s; tests). */
  discardTimeoutMs: number | null = null;
  /** The account-transfer identity key (not set: resolved from the config; tests). */
  transferIdentityKey: Buffer | null | undefined = undefined;
  /** The previous account-transfer identity key (not set: resolved from the config; tests). */
  transferIdentityKeyPrevious: Buffer | null | undefined = undefined;
  /** The TOTP keys, in effect and previous (not set: resolved from the config; tests). */
  totpKeys: { current: Buffer | null; previous: Buffer | null } | undefined = undefined;
  /** The core's record of account erasures in progress (not set: not consulted). */
  erasures: ErasureRecordsLike | null = null;
  /** How long an erasure record stays untouched before its erasure counts as stopped (set with `erasures`). */
  staleErasureMs = 0;
  /** This core's identity and the platform's name -> core rows (not set: not consulted, none written). */
  coreRouting: CoreRoutingLike | null = null;
  /** Set once the single-core check of the platform's cores ran. */
  singleCoreStoreChecked = false;
  /** The accounts this restore wrote over (they existed on this core before it): a rollback empties them, never removes them. */
  preExistingAccounts: Set<string> = new Set();
  /**
   * The configuration the erasure ledger's settings and key are read from
   * (not set: the ledger is not consulted), and the audit's (`audit.active`,
   * `audit.onUserDelete`; not set: a restore clears the audit trail it
   * overwrites, and records nothing).
   */
  ledgerConfig: { get (key: string): unknown } | null = null;
  /** What the `account.restored` record of each account restored by this run says, by the id restored under (`recordRestored`). */
  restoreFacts: Map<string, RestoreFacts> = new Map();
  /** What the audit import of each account did (null: not told), and whether it failed, by the id restored under, until its restore facts take it. */
  auditImports: Map<string, { result: ImportFacts | null, failed: boolean }> = new Map();
  /**
   * Under `audit.onUserDelete: keep`, the accounts whose audit trail this
   * restore created (none there before its import): an undone restore that
   * removes the account removes that trail too.
   */
  auditTrailsCreated: Set<string> = new Set();

  async init () {
    const { getStorageLayer, getUsersLocalIndex, getUserAccountStorage } = require('storage');
    const { getEventFiles } = require('storage/src/eventFiles/getEventFiles.ts');
    const storages = require('storages');
    this.storageLayer = await getStorageLayer();
    this.usersLocalIndex = await getUsersLocalIndex();
    this.userAccountStorage = await getUserAccountStorage();
    this.eventFiles = await getEventFiles();
    this.platformDB = storages.platformDB;
    this.auditStorage = storages.auditStorage;
    this.seriesConnection = storages.seriesConnection;
    this.managedStore = storages.managedStore ?? null;
    const { getExternalIdsService } = await import('business/src/external-ids/service.ts');
    this.externalIds = await getExternalIdsService();
    const { getErasuresLocal, STALE_ERASURE_MS } = await import('business/src/auth/erasures.ts');
    this.erasures = await getErasuresLocal();
    this.staleErasureMs = STALE_ERASURE_MS;
    const { getPlatform } = require('platform');
    this.coreRouting = await getPlatform();
    const { getLogger, getConfig } = require('@pryv/boiler');
    this.logger = getLogger('restore');
    this.ledgerConfig = await getConfig();
    await accountStreams.init();
    return this;
  }

  /**
   * Restore all users and platform data from a backup.
   * @param [options]
   * @param [options.overwrite=true] - clearAll before import
   * @param [options.skipPlatform=false] - skip platform data
   * @param [options.skipConflicts=false] - skip conflicting users instead of failing
   *   (requires `deleteOnSuccess` or `moveOnSuccess`)
   * @param [options.deleteOnSuccess=false] - the caller deletes the backup after
   *   a successful restore (not acted on here)
   * @param [options.moveOnSuccess] - the caller moves the backup to this path
   *   after a successful restore (not acted on here)
   * @param [options.restoreErased=false] - restore accounts erased after the backup
   * @param [options.deferRestoredStamp=false] - see `RestoreOptions`
   * @param [options.skipManaged=false] - see `RestoreOptions`
   */
  async restoreAllUsers (reader: BackupReaderLike, options: RestoreOptions = {}) {
    const opts: RestoreOptions = Object.assign({ overwrite: true, skipPlatform: false, skipConflicts: false }, options);

    if (opts.skipConflicts && !opts.deleteOnSuccess && !opts.moveOnSuccess) {
      throw new Error('--skip-conflicts requires --delete-on-success or --move-on-success');
    }

    const manifest = await reader.readManifest();
    assertRestorableUsers(manifest.users);
    const isReserved = await this._reservedUsernameCheck();
    assertRestorableUsernames(manifest.users.map((u: UserManifest) => u.username), isReserved, 'user entry(ies) of the backup manifest');
    assertRestorableUsernames(manifest.users.flatMap(aliasesOf), isReserved, 'alias(es) of the backup manifest');
    await this._warnListedUsernames(manifest.users.map((u: UserManifest) => u.username));
    await this._assertManagedRestorable(reader, manifest.users, opts, true);
    // Platform rows are read and checked before any user is restored, and
    // written after them.
    const platformRead = opts.skipPlatform ? null : await this._readPlatform(reader, isReserved);
    const runs = Array.isArray(manifest.runs) ? manifest.runs : null;
    this.logger.info(`Restoring from backup: format=${manifest.formatVersion} type=${manifest.backupType} users=${manifest.users.length}` +
      (runs != null ? ` runs=${runs.length} (${runs.map((r) => r.runId).join(', ')})` : ''));
    // Accounts deleted along the chain are restored nowhere: say so, by name.
    const deleted = Array.isArray(manifest.deletedUsers) ? manifest.deletedUsers : [];
    for (const d of deleted) this.logger.info(deletedUserMessage(d));

    // Accounts erased after the backup was taken are not brought back
    // (--restore-erased overrides it): the backup's ledger rows first.
    await this._mergeErasureLedger(platformRead);
    const erased = await this._erasedSinceBackup(manifest, manifest.users, opts.restoreErased === true, opts.overwrite !== false);
    const refusedIds = new Set(erased.refused.map((r) => r.userId));
    const users = manifest.users.filter((u: UserManifest) => !refusedIds.has(u.userId));

    // Detect conflicts: on this core, and accounts the platform routes to
    // another core (skipped with --skip-conflicts, like the others). An
    // account is listed once, with its first conflict.
    const localConflicts = await this._detectConflicts(users);
    const locallyConflicting = new Set(localConflicts.map((c) => c.userId));
    const conflicts = [...localConflicts, ...await this._detectOtherCoreAccounts(users.filter((u: UserManifest) => !locallyConflicting.has(u.userId)))];
    const report: { restored: UserManifest[], skipped: UserManifest[], conflicts: ConflictRef[], deleted: DeletedUserRef[], extIdNamespaceSaltMismatch: string[], uniqueValuesLost: number, emailsHeldElsewhere: AccountRef[], externalIds: ExternalIdRestoreSummary, aliases: AliasRestoreSummary, erasuresWithdrawn: AccountErasureRow[], erasedSince: ErasedSinceRef[], erasedRestored: ErasedSinceRef[], restoredStampFailed: ErasedSinceRef[], managedRetained: ManagedRetainedSummary, dnsRecords: DnsRecordRestoreSummary } =
      { restored: [], skipped: [], conflicts, deleted, extIdNamespaceSaltMismatch: [], uniqueValuesLost: 0, emailsHeldElsewhere: [], externalIds: emptyExtIdSummary(), aliases: emptyAliasSummary(), erasuresWithdrawn: [], erasedSince: erased.refused, erasedRestored: [], restoredStampFailed: [], managedRetained: emptyManagedRetainedSummary(), dnsRecords: emptyDnsRecordRestoreSummary() };
    const imported: ImportedAccount[] = [];
    const pendingAliases: PendingAliases[] = [];

    if (conflicts.length > 0 && !opts.skipConflicts) {
      const conflictDesc = conflicts.map(c => `${c.username} (${c.reason})`).join(', ');
      const otherCore = conflicts.some((c) => c.kind === 'other-core') ? ' ' + OTHER_CORE_ADVICE : '';
      throw new Error(`Restore aborted: ${conflicts.length} conflict(s): ${conflictDesc}.${otherCore} Nothing was restored.`);
    }

    const conflictUserIds = new Set(conflicts.map(c => c.userId));
    await this._assertNoRunningErasure(users.filter((u: UserManifest) => !conflictUserIds.has(u.userId)));
    // Every account to restore read once before the first is cleared or
    // written: one the import would refuse stops the restore here. So are
    // the managed data retained for erased accounts and the platform rows
    // (all of them: the rows of an account skipped below too).
    await this._precheckImports(reader, users.filter((u: UserManifest) => !conflictUserIds.has(u.userId))
      .map((u: UserManifest) => ({ userId: u.userId, username: u.username, targetUserId: u.userId })), opts, sourceEngineOf(manifest),
    { platformRead, managedRetained: true });

    try {
      for (const userManifest of users) {
        const { userId, username } = userManifest;

        if (conflictUserIds.has(userId)) {
          this.logger.info(`Skipping conflicting user: ${username} (${userId})`);
          report.skipped.push({ userId, username });
          continue;
        }

        imported.push(await this._restoreSingleUser(reader, userId, username, opts, undefined, report.erasuresWithdrawn,
          { snapshotMs: snapshotMsOf(manifest, userId), override: erased.override.find((r) => r.userId === userId) ?? null, sourceEngine: sourceEngineOf(manifest), auditChain: userManifest.auditChain }));
        pendingAliases.push({ userId, username, aliases: aliasesOf(userManifest) });
        report.restored.push({ userId, username });
      }

      // The managed data retained for erased accounts: no account, no users
      // index entry; an account refused above (erased since the backup) has
      // its retained data restored here all the same.
      report.managedRetained = await this._restoreManagedRetained(reader, opts);

      if (platformRead != null) {
        // Only the rows of the accounts restored: the others keep their current rows.
        const written = await this._writePlatform(await this._accountPlatformRows(platformRead, report.restored, imported));
        report.extIdNamespaceSaltMismatch = written.extIdNamespaceSaltMismatch;
        report.uniqueValuesLost = written.uniqueValuesLost;
        report.dnsRecords = written.dnsRecords;
      }
      report.emailsHeldElsewhere = await this._emailsHeldElsewhere(report.restored);
      // After the platform rows: the namespaces they restore are known.
      report.externalIds = await this._restoreExternalIds(imported);
      // After the platform rows too: their alias rows are confirmed, not refused.
      report.aliases = await this._restoreAliases(pendingAliases);
      const restoredIds = new Set(report.restored.map((u) => u.userId));
      report.erasedRestored = erased.override.filter((r) => restoredIds.has(r.userId));
      // Deferred: the caller marks them once its own checks passed (bin/backup.js after --verify-integrity).
      if (opts.deferRestoredStamp !== true) {
        report.restoredStampFailed = await this.stampRestored(report.erasedRestored);
        await this.recordRestored(report.restored);
      }
    } catch (err) {
      if (report.restored.length > 0) {
        this.logger.error(`Restore stopped by a failure: the ${report.restored.length} account(s) restored before it are kept (their withdrawn erasures, if any, stay withdrawn): ` +
          report.restored.map((u) => `${u.username} (${u.userId})`).join(', '));
        // Kept: their record of the restore, deferred or not (the caller never sees this run's report).
        await this.recordRestored(report.restored);
      }
      throw err;
    }

    this.logger.info(`Restore complete: ${report.restored.length} restored, ${report.skipped.length} skipped, ` +
      `${report.erasuresWithdrawn.length} unfinished erasure(s) withdrawn` +
      (report.erasedSince.length > 0 ? `, ${report.erasedSince.length} erased after the backup (not restored)` : ''));
    return report;
  }

  /**
   * Restore a single user from backup.
   * @param [options]
   * @param [options.overwrite=false] - clearAll before import
   * @param [options.skipPlatform=false] - write none of the account's platform rows
   * @param [options.remapUserId] - remap to a different userId
   */
  async restoreUser (userId: string, reader: BackupReaderLike, options: RestoreOptions = {}) {
    const opts: RestoreOptions = Object.assign({ overwrite: false, skipPlatform: false }, options);
    const manifest = await reader.readManifest();

    const deleted = (Array.isArray(manifest.deletedUsers) ? manifest.deletedUsers : []).find((d) => d.userId === userId);
    if (deleted != null) throw new Error(deletedUserMessage(deleted));
    const userManifest = manifest.users.find((u: UserManifest) => u.userId === userId);
    if (!userManifest) {
      throw new Error(`User ${userId} not found in backup manifest`);
    }

    const targetUserId = opts.remapUserId || userId;
    const { username } = userManifest;
    assertRestorableUsers([userManifest, { userId: targetUserId, username }]);
    const isReserved = await this._reservedUsernameCheck();
    assertRestorableUsernames([username], isReserved, 'user entry(ies) of the backup manifest');
    assertRestorableUsernames(aliasesOf(userManifest), isReserved, 'alias(es) of the backup manifest');
    await this._warnListedUsernames([username]);
    await this._assertManagedRestorable(reader, [userManifest], opts, false);

    // Check conflicts
    const conflicts = await this._detectConflicts([{ userId: targetUserId, username }]);
    // The username now belongs to another account: overwriting would mix the
    // backed-up account into that one (its data cleared, the backup's
    // imported over it). Never, even with --overwrite.
    const nameTaken = conflicts.find((c) => c.kind === 'username-taken');
    if (nameTaken != null) {
      throw new Error(`User ${username} cannot be restored: ${nameTaken.reason}. Nothing was restored.`);
    }
    // The account lives on another core (or its erasure there has not
    // completed): never, even with --overwrite.
    const [otherCore] = await this._detectOtherCoreAccounts([{ userId: targetUserId, username }]);
    if (otherCore != null) {
      throw new Error(`User ${username} cannot be restored on this core: ${otherCore.reason}. ${OTHER_CORE_ADVICE} Nothing was restored.`);
    }
    if (conflicts.length > 0 && !opts.overwrite) {
      throw new Error(`User ${username} conflicts with existing data: ${conflicts[0].reason}. Use --overwrite to replace.`);
    }
    await this._assertNoRunningErasure([{ userId: targetUserId, username }]);
    // The account's own rows only: the other rows of a whole backup are not
    // read for this restore, nor checked.
    const platformRead = opts.skipPlatform ? null : await this._readPlatform(reader, isReserved, [{ username }]);
    // An account erased after the backup was taken is not brought back
    // without --restore-erased (checked on the backed-up id).
    await this._mergeErasureLedger(platformRead);
    const erased = await this._erasedSinceBackup(manifest, [{ userId, username, targetUserId }], opts.restoreErased === true, opts.overwrite === true);
    if (erased.refused.length > 0) {
      throw new Error(`User ${username} (${userId}) was ${erasedText(erased.refused[0])}: not restored. ` +
        'Pass --restore-erased to restore it anyway (its erasure record is kept, marked restored). No account data was restored ' +
        '(the backup\'s erasure records, if any, were merged into the ledger).');
    }

    // Before the account is cleared (--overwrite) or written: the import
    // would refuse it.
    await this._precheckImports(reader, [{ userId, username, targetUserId }], opts, sourceEngineOf(manifest), { platformRead });

    const erasuresWithdrawn: AccountErasureRow[] = [];
    const imported = await this._restoreSingleUser(reader, userId, username, opts, targetUserId, erasuresWithdrawn,
      { snapshotMs: snapshotMsOf(manifest, userId), override: erased.override[0] ?? null, sourceEngine: sourceEngineOf(manifest), auditChain: userManifest.auditChain });

    const restored = [{ userId: targetUserId, username }];
    try {
      // From a whole backup, its external-id namespace rows too (absent ones
      // written, a present one kept): the account's ids need their namespace.
      const written = platformRead != null
        ? await this._writePlatform(await this._accountPlatformRows(platformRead, restored, [imported]))
        : { uniqueValuesLost: 0, extIdNamespaceSaltMismatch: [] };
      const { uniqueValuesLost, extIdNamespaceSaltMismatch } = written;
      const emailsHeldElsewhere = await this._emailsHeldElsewhere(restored);
      const externalIds = await this._restoreExternalIds([imported]);
      const aliases = await this._restoreAliases([{ userId: targetUserId, username, aliases: aliasesOf(userManifest) }]);
      const restoredStampFailed = opts.deferRestoredStamp === true ? [] : await this.stampRestored(erased.override);
      if (opts.deferRestoredStamp !== true) await this.recordRestored(restored);

      this.logger.info(`Single-user restore complete: ${username}` + (erasuresWithdrawn.length > 0 ? ' (its unfinished erasure withdrawn)' : ''));
      return { restored, skipped: [], conflicts, extIdNamespaceSaltMismatch, uniqueValuesLost, emailsHeldElsewhere, externalIds, aliases, erasuresWithdrawn, erasedSince: [], erasedRestored: erased.override, restoredStampFailed };
    } catch (err) {
      this.logger.error(`Restore of user ${username} (${targetUserId}) stopped by a failure after its data was restored: the account is kept` +
        (erasuresWithdrawn.length > 0 ? ' (its withdrawn erasure stays withdrawn)' : ''));
      // Kept: its record of the restore, deferred or not (the caller never sees this run's report).
      await this.recordRestored(restored);
      throw err;
    }
  }

  /**
   * Restore platform data only.
   */
  async restorePlatform (reader: BackupReaderLike) {
    await reader.readManifest();
    await this._restorePlatform(reader);
  }

  /**
   * The reserved-name check that refuses a restore: the names the platform
   * routes itself (hosted-site names re-read first), or `isReservedUsername`
   * when set. The registration word list is not part of it: an account
   * registered before a word was listed, or on another platform, restores.
   */
  async _reservedUsernameCheck (): Promise<(name: string) => boolean> {
    if (this.isReservedUsername != null) return this.isReservedUsername;
    const { getPlatform } = require('platform');
    const platform = await getPlatform();
    await platform.refreshPlatformNames();
    return (name: string) => platform.isUsernameRoutingReserved(name);
  }

  /**
   * Log a warning for each restored username that the registration word list
   * would refuse today (it restores; a new account could not take the name).
   */
  async _warnListedUsernames (usernames: string[]): Promise<void> {
    let isListed = this.isListedUsername;
    if (isListed == null) {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      isListed = (name: string) => platform.isUsernameInReservedList(name);
    }
    for (const name of new Set(usernames)) {
      if (isListed(name)) this.logger.warn(`Restoring username "${name}": a reserved word for new registrations (restored as is).`);
    }
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  /**
   * Restore one account's data. Its external ids are read here and returned,
   * not linked: the caller links them after the platform rows are written.
   */
  async _restoreSingleUser (reader: BackupReaderLike, userId: string, username: string, opts: RestoreOptions, targetUserId?: string, erasuresWithdrawn: AccountErasureRow[] = [],
    backup: { snapshotMs: number | null; override: ErasedSinceRef | null; sourceEngine?: string | null; auditChain?: unknown } = { snapshotMs: null, override: null }): Promise<ImportedAccount> {
    targetUserId = targetUserId || userId;

    this.logger.info(`Restoring user: ${username} (${userId}${targetUserId !== userId ? ' -> ' + targetUserId : ''})`);

    // Without overwrite, an account this core still indexes is not restored
    // (the index refuses it): refused before its erasure record is touched.
    const existed = await this._isIndexed(targetUserId);
    if (!opts.overwrite && existed) {
      throw new Error(`User ${username} (${targetUserId}) exists on this core: use --overwrite to replace it. Nothing was restored for this account.`);
    }
    // A rollback empties such an account, it never removes it.
    if (existed) (this.preExistingAccounts ??= new Set()).add(targetUserId);

    // Before anything is written: the auto-deletion sweep must not complete
    // the account's erasure on what the restore brings back. Put back if this
    // account's restore fails; it stands once the account is restored, even
    // when a later step of the run fails.
    const withdrawn = await this._withdrawStoppedErasure(targetUserId, username);
    let rowCreated: boolean;
    try {
      // Routed here before its data is written: a name another core took
      // since the check refuses the account.
      rowCreated = await this._claimUserCore(username);
    } catch (err) {
      // Nothing written: the erasure resumes where it stopped, its done
      // steps are not run again.
      if (withdrawn != null) await this._putBackErasures([withdrawn], errorMessage(err), true);
      throw err;
    }
    let pending: ImportedAccount;
    try {
      pending = await this._importUser(reader, userId, username, opts, targetUserId, backup.sourceEngine ?? null);
    } catch (err) {
      if (rowCreated) await this._releaseUnindexedClaim(username);
      if (withdrawn != null) await this.rearmWithdrawnErasures([withdrawn], errorMessage(err));
      throw err;
    }
    if (withdrawn != null) erasuresWithdrawn.push(withdrawn);
    // Written once the run keeps the account (`recordRestored`).
    const afterErasure = backup.override != null
      ? (backup.override.unfinished != null ? 'unfinished' : 'completed')
      : (withdrawn != null ? 'unfinished' : null);
    // The audit chain: stated when the import ran with the chain on or
    // failed, or when the backup carries the account's chain summary. A count
    // the engine did not give is left out, never written 0.
    const auditImport = this.auditImports?.get(targetUserId) ?? null;
    this.auditImports?.delete(targetUserId);
    const source = auditChainSummaryOf(backup.auditChain);
    // Under `keep`, restored under its own id onto a trail that was there:
    // the backup's claimed head is compared with the kept chain (a WARN when
    // it differs; the record copies the claim either way).
    if (source != null && this.auditStorage != null && this._keepsAuditTrails() && targetUserId === userId && this.auditTrailsCreated?.has(targetUserId) !== true) {
      await this._warnClaimedHeadDiffers(targetUserId, source);
    }
    const r = auditImport?.result ?? null;
    const failed = auditImport?.failed === true;
    const auditChain: RestoredAuditChain | null = r?.chained === true || failed || source != null
      ? {
          ...(r != null ? { imported: r.imported, ...(typeof r.linked === 'number' ? { linked: r.linked } : {}) } : {}),
          firstSeq: r?.firstSeq ?? null,
          lastSeq: r?.lastSeq ?? null,
          ...(failed ? { failed: true } : {}),
          ...(source != null ? { source } : {})
        }
      : null;
    if (r != null && r.chained && typeof r.linked === 'number' && r.linked < r.imported) {
      this.logger.warn(`Audit import of user ${targetUserId}: ${r.imported - r.linked} of the ${r.imported} imported record(s) are outside the audit chain (see the errors above)`);
    }
    (this.restoreFacts ??= new Map()).set(targetUserId, { snapshotMs: backup.snapshotMs, target: existed ? 'existing' : 'new', afterErasure, auditChain });
    return pending;
  }

  /**
   * Write the `account.restored` record of each of `accounts` this run
   * restored (by the id restored under), in its trail: once the account is
   * kept, after the records the backup held. A rolled-back account is not
   * passed. Never throws: a record that cannot be written is logged and
   * counted as lost by the audit. Each account's record is written once; one
   * written outside the audit chain is logged as an ERROR (the `restore`
   * checkpoint does not cover it).
   */
  async recordRestored (accounts: Array<{ userId: string }>): Promise<void> {
    if (this.ledgerConfig == null || this.restoreFacts == null) return;
    let recordAccountRestored: typeof import('../auth/accountAudit.ts').recordAccountRestored;
    try {
      ({ recordAccountRestored } = await import('../auth/accountAudit.ts'));
    } catch (err: unknown) {
      this.logger.error(`The audit records of the restore of ${accounts.length} account(s) were not written (${errorMessage(err)})`);
      return;
    }
    for (const { userId } of accounts) {
      const facts = this.restoreFacts.get(userId);
      if (facts == null) continue;
      this.restoreFacts.delete(userId);
      let outcome: Awaited<ReturnType<typeof recordAccountRestored>> | null = null;
      try {
        outcome = await recordAccountRestored(userId, facts, this.ledgerConfig);
      } catch (err: unknown) {
        this.logger.error(`The audit record of the restore of user ${userId} was not written (${errorMessage(err)})`);
      }
      // Written once, outside the chain: said here, never rate limited.
      if (outcome?.chained === false && outcome.checkpointSeq != null) {
        this.logger.error(`The audit record of the restore of user ${userId} was written outside the audit chain: the restore checkpoint (seq ${outcome.checkpointSeq}) ` +
          `does not cover it; bin/audit-chain.js verify --user ${userId} reports it (unchained-row)`);
      }
    }
  }

  /**
   * Remove the routing row this restore wrote for `username` when the account
   * is not in this core's index after its restore failed (it failed before
   * the account was indexed, or the index entry it added was released): the
   * name is then free again on every core. An account still indexed keeps
   * the row (a retry confirms it; the erasure put back removes it with the
   * account).
   */
  async _releaseUnindexedClaim (username: string): Promise<void> {
    const routing = this.coreRouting;
    if (routing == null) return;
    try {
      if (await this._isNameIndexed(username)) return;
      if (await routing.deleteUserCoreIfValue(username, routing.coreId)) {
        this.logger.warn(`Restore of user ${username} failed and the account is not in this core's index: the routing row this restore wrote is removed`);
      }
    } catch (err: unknown) {
      this.logger.error(`Restore of user ${username} failed and the account is not in this core's index, and the routing row this restore wrote could not be removed (${errorMessage(err)}): ` +
        'run bin/reconcile-user-cores.js on this core to remove it');
    }
  }

  /**
   * Write one account's data from the backup (index entry, data, attachments,
   * account fields, audit, series) and read its external ids and its verified
   * email addresses.
   */
  async _importUser (reader: BackupReaderLike, userId: string, username: string, opts: RestoreOptions, targetUserId: string, sourceEngine: string | null = null): Promise<ImportedAccount> {
    // The account in the backup first: a reader that refuses it (a file that
    // differs from its run's file table, a link) does so before anything of
    // the account is written or cleared.
    const userReader = await reader.openUser(userId);
    const userLocalDirectory = require('storage').userLocalDirectory;
    // An erased account's kept directory: marked again if this restore fails.
    const wasErased: boolean = await userLocalDirectory.hasErasedMarker(targetUserId);
    // Under `keep`, before anything is written: whether the account had a trail.
    if (this._keepsAuditTrails() && !await this._hasAuditTrail(targetUserId)) {
      (this.auditTrailsCreated ??= new Set()).add(targetUserId);
    } else {
      this.auditTrailsCreated?.delete(targetUserId);
    }

    // Ensure user exists in local index
    let indexedHere = false;
    try {
      await this.usersLocalIndex.addUser(username, targetUserId);
      // An account this core indexed before (under another name) keeps its
      // entries: releasing by id would remove them too.
      indexedHere = this.preExistingAccounts?.has(targetUserId) !== true;
    } catch (e) {
      // The user may already exist: fine when overwriting
      if (!opts.overwrite) throw e;
    }
    try {
      // Entry refused above (overwrite): an erased marker left in the
      // account's kept local directory goes all the same, before its data.
      await userLocalDirectory.unmarkErased(targetUserId);
      return await this._writeUserData(userReader, username, opts, targetUserId, userId, sourceEngine);
    } catch (err) {
      await this._clearFailedAccount(targetUserId, username, indexedHere, err);
      if (wasErased) {
        try {
          await userLocalDirectory.remarkErased(targetUserId);
        } catch (markErr: unknown) {
          this.logger.error(`Restore of user ${username} (${targetUserId}) failed, and its erased marker could not be put back (${errorMessage(markErr)})`);
        }
      }
      throw err;
    }
  }

  /**
   * A restore that failed once the account was written to (a database
   * error, a full disk): what was written for it is cleared, as the clear
   * before an overwrite does, and the index entry this restore added is
   * released, so no half-restored account stays. An account indexed before
   * the restore (`--overwrite`) keeps its entry, emptied. A failure of this
   * cleanup is logged; the restore's own error is the one reported.
   */
  async _clearFailedAccount (userId: string, username: string, indexedHere: boolean, cause: unknown): Promise<void> {
    const what = `Restore of user ${username} (${userId}) failed (${errorMessage(cause)})`;
    try {
      await this._clearUserData({ id: userId }, userId, username, indexedHere);
      if (indexedHere) await this.usersLocalIndex.deleteById(userId);
      this.logger.error(`${what}: what was written for it is cleared` +
        (indexedHere ? ' and the account is removed from this core\'s index' : '; the account, on this core before the restore, is left empty'));
    } catch (err: unknown) {
      this.logger.error(`${what}, and clearing what was written for it failed too (${errorMessage(err)}): ` +
        'the account is left partly restored; restore it again with --overwrite, or delete it');
    }
  }

  /**
   * The account-transfer identity of restored account fields, sealed under
   * the identity key in effect and bound to the restored account id (at-rest
   * envelope version 2 binds it to its account id): re-bound when restored
   * under another user id, and sealed again when it opens only under the
   * previous key (`account.autoDeletion.transfer.identitySecretsKeyPrevious`:
   * a backup made before a re-key). One that opens under neither key (another
   * platform's key, a former key no longer configured) is kept as it is, then
   * reads as no identity, and is reported. The clear identity never leaves
   * this process.
   */
  async _rebindIdentityFields (fields: unknown[], sourceUserId: string, targetUserId: string): Promise<unknown[]> {
    const { IDENTITY_FIELD, identityContext } = require('../autoDeletion/state.ts') as typeof import('../autoDeletion/state.ts');
    const { classifyEnvelope, resealEnvelope } = require('../keys/envelopeRekey.ts') as typeof import('../keys/envelopeRekey.ts');
    const { decrypt, encrypt } = require('../acme/AtRestEncryption.ts') as typeof import('../acme/AtRestEncryption.ts');
    type FieldRow = { field: string; value: string };
    const isIdentity = (f: unknown): f is FieldRow =>
      f != null && typeof f === 'object' && (f as FieldRow).field === IDENTITY_FIELD && typeof (f as FieldRow).value === 'string';
    if (!fields.some(isIdentity)) return fields;
    const moved = sourceUserId !== targetUserId;
    const as = moved ? ` restored as ${targetUserId}` : '';
    let keys: { current: Buffer | null; previous: Buffer | null };
    try {
      keys = await this._transferIdentityKeys();
    } catch (err: unknown) {
      this.logger.warn(`the transfer identity of user ${sourceUserId}${as} is kept as it is: the identity keys cannot be read (${(err as Error).message}); ` +
        'it may read as no identity');
      return fields;
    }
    return fields.map((f) => {
      if (!isIdentity(f)) return f;
      if (keys.current == null) {
        if (moved) this.logger.warn(`the transfer identity of user ${sourceUserId}${as} is kept as it is: no identity key is configured, it reads as no identity`);
        return f;
      }
      const from = identityContext(sourceUserId);
      const to = identityContext(targetUserId);
      const cls = classifyEnvelope(f.value, { current: keys.current, previous: keys.previous }, from);
      if (cls === 'neither') {
        this.logger.warn(`the transfer identity of user ${sourceUserId}${as} opens under neither the identity key in effect nor ` +
          `${keys.previous == null ? 'a previous one (account.autoDeletion.transfer.identitySecretsKeyPrevious is not set)' : 'account.autoDeletion.transfer.identitySecretsKeyPrevious'}: ` +
          'kept as it is, it reads as no identity (a backup made under a former identity key: set that key in ' +
          'account.autoDeletion.transfer.identitySecretsKeyPrevious and restore again)');
        return f;
      }
      if (cls === 'current' && !moved) return f;
      try {
        const fromKey = cls === 'current' ? keys.current : keys.previous as Buffer;
        // The same account id: sealed again under the key in effect, opened again first. Another id: re-bound too.
        const value = moved
          ? reseal(f.value, fromKey, keys.current, from, to)
          : resealEnvelope(f.value, fromKey, keys.current, from);
        if (cls === 'previous') this.logger.info(`the transfer identity of user ${sourceUserId}${as} was sealed again under the identity key in effect (it was under the previous one)`);
        return { ...f, value };
      } catch (err: unknown) {
        this.logger.warn(`the transfer identity of user ${sourceUserId}${as} could not be sealed again ` +
          `(${(err as Error).message}); kept as it is, it reads as no identity`);
        return f;
      }
    });

    /** Opened under `fromKey` with the context of the source, sealed under `toKey` with the target's, opened again before it is used. */
    function reseal (envelope: string, fromKey: Buffer, toKey: Buffer, fromContext: string, toContext: string): string {
      const clear = decrypt(envelope, fromKey, fromContext);
      let back: Buffer | null = null;
      try {
        const next = encrypt(clear, toKey, toContext);
        back = decrypt(next, toKey, toContext);
        if (!back.equals(clear)) throw new Error('the re-sealed identity does not open to the same value');
        return next;
      } finally {
        clear.fill(0);
        back?.fill(0);
      }
    }
  }

  /**
   * The profile items of an account, with its TOTP secret sealed again under
   * the TOTP key in effect when it opens only under the previous one
   * (`services.mfa.methods.totp.secretsKeyPrevious`: a backup made before a
   * re-key). A secret that opens under neither key is kept as it is and
   * reported: the user signs in with a recovery code and enrols again.
   */
  async _resealTotpSecret (items: unknown[], userId: string): Promise<unknown[]> {
    const { classifyEnvelope, resealEnvelope, TOTP_PROFILE_ID } = require('../keys/envelopeRekey.ts') as typeof import('../keys/envelopeRekey.ts');
    type Item = { id?: string; data?: { mfa?: { totp?: { secret?: unknown } } } };
    const index = items.findIndex((i) => (i as Item)?.id === TOTP_PROFILE_ID && typeof (i as Item).data?.mfa?.totp?.secret === 'string');
    if (index === -1) return items;
    const item = items[index] as Item & { data: { mfa: { totp: { secret: string } } } };
    let keys: { current: Buffer | null; previous: Buffer | null };
    try {
      keys = await this._totpKeys();
    } catch (err: unknown) {
      this.logger.warn(`the TOTP secret of user ${userId} is restored as it is: the TOTP keys cannot be read (${(err as Error).message})`);
      return items;
    }
    if (keys.current == null) return items;
    const secret = item.data.mfa.totp.secret;
    const cls = classifyEnvelope(secret, { current: keys.current, previous: keys.previous });
    if (cls === 'current') return items;
    if (cls === 'neither') {
      this.logger.warn(`the TOTP secret of user ${userId} opens under neither the TOTP key in effect nor ` +
        `${keys.previous == null ? 'a previous one (services.mfa.methods.totp.secretsKeyPrevious is not set)' : 'services.mfa.methods.totp.secretsKeyPrevious'}: ` +
        'restored as it is, the user signs in with a recovery code and enrols again (a backup made under a former TOTP key: set that key in ' +
        'services.mfa.methods.totp.secretsKeyPrevious and restore again)');
      return items;
    }
    const resealed = resealEnvelope(secret, keys.previous as Buffer, keys.current);
    const out = items.slice();
    out[index] = { ...item, data: { ...item.data, mfa: { ...item.data.mfa, totp: { ...item.data.mfa.totp, secret: resealed } } } };
    this.logger.info(`the TOTP secret of user ${userId} was sealed again under the TOTP key in effect (it was under the previous one)`);
    return out;
  }

  /** The TOTP keys of this platform (`totpKeys` set: tests). */
  async _totpKeys (): Promise<{ current: Buffer | null; previous: Buffer | null }> {
    if (this.totpKeys !== undefined) return this.totpKeys;
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const { resolveTotpKeys } = require('../mfa/totpKeys.ts') as typeof import('../mfa/totpKeys.ts');
    return await resolveTotpKeys(config.get('services:mfa:methods:totp'));
  }

  /** The account-transfer identity key of this platform (`transferIdentityKey` set: tests). */
  async _transferIdentityKey (): Promise<Buffer | null> {
    if (this.transferIdentityKey !== undefined) return this.transferIdentityKey;
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const { resolveIdentityKey } = require('../autoDeletion/state.ts') as typeof import('../autoDeletion/state.ts');
    const { readKeyRoot } = require('../keys/keyRoot.ts') as typeof import('../keys/keyRoot.ts');
    return resolveIdentityKey(config.get('account:autoDeletion:transfer:identitySecretsKey'), readKeyRoot(config)?.ikm);
  }

  /**
   * The identity keys of this platform, in effect and previous
   * (`transferIdentityKey` / `transferIdentityKeyPrevious` set: tests).
   */
  async _transferIdentityKeys (): Promise<{ current: Buffer | null; previous: Buffer | null }> {
    const current = await this._transferIdentityKey();
    if (this.transferIdentityKeyPrevious !== undefined) return { current, previous: this.transferIdentityKeyPrevious };
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const { resolveIdentityKeyPrevious } = require('../autoDeletion/state.ts') as typeof import('../autoDeletion/state.ts');
    return { current, previous: resolveIdentityKeyPrevious(config.get('account:autoDeletion:transfer:identitySecretsKeyPrevious')) };
  }

  /** Write the data of one account, opened in the backup and indexed. */
  async _writeUserData (userReader: UserReader, username: string, opts: RestoreOptions, targetUserId: string, sourceUserId: string = targetUserId, sourceEngine: string | null = null): Promise<ImportedAccount> {
    const user = { id: targetUserId };

    // Clear existing data if overwrite requested
    if (opts.overwrite) {
      await this._clearUserData(user, targetUserId, username);
    }

    // Import order, for logical consistency:
    // 1. Streams (events and accesses reference streamIds)
    // 2. Accesses (may reference streams via permissions)
    // 3. Profile, Webhooks (independent)
    // 4. Events (reference streams, may have headId references to other events)
    // 5. Managed store data
    // 6. Attachments (reference events)
    // 7. Account data, Audit, Series (independent)
    // 8. External ids and SSO bindings: read here, written by the caller
    // No engine enforces foreign keys between these collections, but the
    // order is kept in case constraints are added.
    const streams: unknown[] = [];
    for await (const stream of await userReader.readStreams()) {
      streams.push(stream);
    }
    if (streams.length > 0) {
      await fromCallback(
        (cb: NodeCallback) => this.storageLayer.streams.importAll(user, streams, cb)
      );
    }

    // Accesses
    const accesses: unknown[] = [];
    for await (const access of await userReader.readAccesses()) {
      accesses.push(access);
    }
    if (accesses.length > 0) {
      await fromCallback(
        (cb: NodeCallback) => this.storageLayer.accesses.importAll(user, accesses, cb)
      );
    }

    // Profile
    const profile: unknown[] = [];
    for await (const item of await userReader.readProfile()) {
      profile.push(item);
    }
    if (profile.length > 0) {
      const items = await this._resealTotpSecret(profile, targetUserId);
      await fromCallback(
        (cb: NodeCallback) => this.storageLayer.profile.importAll(user, items, cb)
      );
    }

    // Webhooks
    const webhooks: unknown[] = [];
    for await (const wh of await userReader.readWebhooks()) {
      webhooks.push(wh);
    }
    if (webhooks.length > 0) {
      await fromCallback(
        (cb: NodeCallback) => this.storageLayer.webhooks.importAll(user, webhooks, cb)
      );
    }

    // Events
    const events: unknown[] = [];
    for await (const event of await userReader.readEvents()) {
      events.push(event);
    }
    if (events.length > 0) {
      await this._importEvents(user, events);
    }

    // Managed store (streams and events the platform controls)
    await this._restoreManagedUser(userReader, targetUserId);

    // Attachments (a file no restored event references is not restored)
    let unreferencedAttachments = 0;
    for await (const { eventId, fileId, stream } of await userReader.readAttachments()) {
      if (eventId == null) {
        await discardStream(stream, () => this.logger.warn(
          `attachment file ${fileId} of user ${targetUserId} (not restored) did not close in time; the restore goes on`),
        this.discardTimeoutMs ?? DISCARD_TIMEOUT_MS);
        unreferencedAttachments++;
        continue;
      }
      await this.eventFiles.saveAttachmentFromStream(stream, targetUserId, eventId, fileId);
    }
    if (unreferencedAttachments > 0) {
      this.logger.warn(`${unreferencedAttachments} attachment file(s) of user ${targetUserId} referenced by no event of the backup: not restored`);
    }

    // Account data
    // Store key-values as values: an export of an earlier release from SQLite
    // holds their JSON text (the manifest's `config.engine` names the source).
    const readAccount = await userReader.readAccountData();
    const accountData = readAccount == null ? null : storeKeyValuesAsValues(readAccount, sourceEngine);
    if (accountData) {
      // The identity under the key in effect (sealed again from the previous key), bound to the restored id.
      if (Array.isArray(accountData.accountFields)) {
        accountData.accountFields = await this._rebindIdentityFields(accountData.accountFields, sourceUserId, targetUserId);
      }
      if (Array.isArray(accountData.storeKeyValues)) {
        const { withoutSuspension } = require('../autoDeletion/state.ts') as typeof import('../autoDeletion/state.ts');
        accountData.storeKeyValues = accountData.storeKeyValues.map(withoutSuspension);
      }
      await this.userAccountStorage._importAll(targetUserId, accountData);
    }

    // Ensure minimum account fields exist (safety net for v1 backups without accountFields)
    const hasAccountFields = (accountData?.accountFields?.length ?? 0) > 0;
    if (!hasAccountFields) {
      const leavesMap = accountStreams.accountLeavesMap;
      const now = timestamp.now();
      let defaultsCreated = 0;
      for (const [streamId, stream] of Object.entries(leavesMap) as Array<[string, { default?: unknown }]>) {
        if (stream.default != null) {
          const fieldName = accountStreams.toFieldName(streamId);
          await this.userAccountStorage.setAccountField(targetUserId, fieldName, stream.default, 'restore', now);
          defaultsCreated++;
        }
      }
      if (defaultsCreated > 0) {
        this.logger.info(`Created ${defaultsCreated} default account fields for user ${targetUserId}`);
      }
    }

    // Audit (optional)
    if (this.auditStorage) {
      try {
        const auditEvents: unknown[] = [];
        for await (const ae of await userReader.readAudit()) {
          auditEvents.push(ae);
        }
        const done = await this._restoreAudit(targetUserId, auditEvents);
        if (this.auditStorage != null) (this.auditImports ??= new Map()).set(targetUserId, { result: done, failed: false });
      } catch (e: unknown) {
        this.logger.warn(`Audit import failed for user ${targetUserId}: ${(e as Error).message}`);
        // What the engine imported before the failure, when it says.
        (this.auditImports ??= new Map()).set(targetUserId, { result: importResultOf((e as { importResult?: unknown } | null)?.importResult), failed: true });
      }
    }

    // Series (optional: skipped when no series engine is configured), all
    // written under the username
    if (this.seriesConnection) {
      try {
        const seriesMeasurements: unknown[] = [];
        for await (const item of await userReader.readSeries()) {
          seriesMeasurements.push(item);
        }
        if (seriesMeasurements.length > 0) {
          await this.seriesConnection.importDatabase(seriesNamespace(username), { measurements: seriesMeasurements });
        }
      } catch (e: unknown) {
        this.logger.warn(`Series import failed for user ${targetUserId}: ${(e as Error).message}`);
      }
    }

    // External ids: a backup written without them (or a reader that does not
    // know them) has none.
    const externalIds: unknown[] = [];
    if (typeof userReader.readExternalIds === 'function') {
      for await (const entry of userReader.readExternalIds()) externalIds.push(entry);
    }

    // SSO bindings (a single-account backup; none in a backup written without
    // them): written with the account's platform rows when the backup has none.
    const ssoBindings: SsoBinding[] = [];
    let invalidBindings = 0;
    if (typeof userReader.readSsoBindings === 'function') {
      for await (const entry of userReader.readSsoBindings()) {
        if (isSsoBinding(entry)) ssoBindings.push({ field: entry.field, value: entry.value });
        else invalidBindings++;
      }
    }
    if (invalidBindings > 0) {
      this.logger.warn(`${invalidBindings} SSO binding(s) of user ${targetUserId} in the backup are not SSO bindings (malformed): not restored`);
    }

    this.logger.info(`User restored: ${username} (${targetUserId})`);
    return { userId: targetUserId, entries: externalIds, verifiedEmails: verifiedEmailsOf(events), ssoBindings };
  }

  /**
   * Refuses the restore (nothing written) when an erasure of one of `users`
   * is running now: its next steps would remove what the restore writes.
   */
  async _assertNoRunningErasure (users: Array<{ userId: string; username: string }>): Promise<void> {
    if (this.erasures == null) return;
    const running: string[] = [];
    for (const { userId, username } of users) {
      const record = await this.erasures.get(userId);
      if (record != null && Date.now() - record.updatedAt < this.staleErasureMs) running.push(`${username} (${userId})`);
    }
    if (running.length > 0) {
      throw new Error(`Restore aborted: an erasure of the account is running now for ${running.join(', ')}; restore once it ended. Nothing was restored.`);
    }
  }

  /**
   * The erasure ledger and its key; `{ error }` when the key cannot be built
   * (the restore then fails closed, see `_erasedSinceBackup`); null when the
   * ledger is not consulted (turned off, or no platform database here).
   */
  _erasureLedger (): { kv: LedgerKv, key: LedgerKey } | { error: string } | null {
    if (this.platformDB == null || this.ledgerConfig == null) return null;
    if (!erasureLedgerConfig(this.ledgerConfig).enabled) return null;
    try {
      return { kv: this.platformDB as unknown as LedgerKv, key: ledgerKey(this.ledgerConfig) };
    } catch (err: unknown) {
      return { error: errorMessage(err) };
    }
  }

  /**
   * Merge the erasure-ledger rows of the backup into the live ledger, before
   * the ledger is consulted (a platform rebuilt since the backup gets back the
   * erasures made before it). Never removes a row (see mergeErasureLedgerRows).
   */
  async _mergeErasureLedger (read: PlatformRead | null): Promise<void> {
    if (read == null || read.erasureLedger.length === 0 || read.erasureLedgerMerged === true) return;
    read.erasureLedgerMerged = true;
    if (this.platformDB == null) return;
    const counts = await mergeErasureLedgerRows(this.platformDB as unknown as LedgerKv, read.erasureLedger);
    this.logger.info(`Erasure ledger: ${counts.written} record(s) of the backup written, ${counts.kept} already present` +
      (counts.skipped > 0 ? `, ${counts.skipped} malformed skipped` : ''));
  }

  /**
   * The accounts of `users` erased after the backup's data of them was taken:
   * the erasure ledger records it (and no restore since), or an erasure of the
   * account on this core started after the backup and stopped unfinished (the
   * data may be gone already, the ledger not written yet; a running one
   * refuses the restore in `_assertNoRunningErasure`). They are not restored,
   * unless `restoreErased`: then they are listed in `override`, and their
   * record is marked restored once the restore holds (`stampRestored`).
   * `targetUserId`: the id the account is restored under (its record of an
   * erasure in progress is that id's). When the ledger key cannot be built,
   * the restore is refused (fails closed) unless `restoreErased`.
   */
  async _erasedSinceBackup (manifest: Manifest, users: Array<{ userId: string, username: string, targetUserId?: string }>, restoreErased: boolean, overwrite = true): Promise<{ refused: ErasedSinceRef[], override: ErasedSinceRef[] }> {
    const out = { refused: [] as ErasedSinceRef[], override: [] as ErasedSinceRef[] };
    const ledger = this._erasureLedger();
    if (ledger == null) return out;
    if ('error' in ledger) {
      if (!restoreErased) {
        throw new Error(`Restore aborted: the erasure ledger cannot be consulted (${ledger.error}), so an account erased after this backup cannot be told apart. ` +
          'Fix the key (accountErasure.ledger.hmacKey, or auth.keyRoot, else auth.adminAccessKey, it is derived from), or pass --restore-erased to restore without the check. Nothing was restored.');
      }
      this.logger.warn(`The erasure ledger cannot be consulted (${ledger.error}): restoring without the check (--restore-erased)`);
      return out;
    }
    const otherKeys = otherKeyWarning(await otherKeyRecordCount(ledger.kv, ledger.key));
    if (otherKeys != null) this.logger.warn('Restore: ' + otherKeys);
    for (const { userId, username, targetUserId } of users) {
      // Without overwrite, an account this core still indexes is not an erased
      // one: the restore refuses it as existing (`_restoreSingleUser`), first.
      if (!overwrite && await this._isIndexed(targetUserId ?? userId)) continue;
      const snapshotMs = snapshotMsOf(manifest, userId);
      let ref: ErasedSinceRef | null = null;
      const entry = await readErasureRecord(ledger.kv, ledger.key, userId);
      // A restore under another user id onto the id of an erased account (not
      // restored since): that erasure stands too, whatever the backup's date,
      // or the backup would be merged into the erased account's kept trail.
      const remapped = targetUserId != null && targetUserId !== userId;
      const targetEntry = remapped ? await readErasureRecord(ledger.kv, ledger.key, targetUserId) : null;
      if (entry != null && erasedAfter(entry, snapshotMs)) {
        ref = { userId, username, deletedAt: entry.deletedAt, trigger: entry.trigger, snapshotBefore: snapshotMs };
      } else if (targetEntry != null && erasedAfter(targetEntry, null)) {
        ref = { userId, username, deletedAt: targetEntry.deletedAt, trigger: targetEntry.trigger, snapshotBefore: snapshotMs, ledgerUserId: targetUserId };
      } else if (this.erasures != null) {
        const local = await this.erasures.get(targetUserId ?? userId);
        if (local != null && Date.now() - local.updatedAt >= this.staleErasureMs && (snapshotMs == null || local.startedAt > snapshotMs)) {
          ref = { userId, username, deletedAt: local.updatedAt, trigger: local.trigger ?? 'unknown', snapshotBefore: snapshotMs, unfinished: { ...local, doneSteps: [...local.doneSteps] } };
        }
      }
      if (ref == null) continue;
      if (restoreErased) {
        out.override.push(ref);
        this.logger.warn(`Restoring user ${username} (${userId}) although ${erasedText(ref)} (--restore-erased): its erasure record is kept, marked restored`);
      } else {
        out.refused.push(ref);
        this.logger.warn(`Not restoring user ${username} (${userId}): ${erasedText(ref)}. Pass --restore-erased to restore it anyway`);
      }
    }
    return out;
  }

  /**
   * Mark restored the erasure record of each account restored with
   * --restore-erased; for an erasure that never completed, its record is
   * written, already marked restored, so the trail exists. Returns the
   * accounts whose record could not be marked: a later `bin/erasures.js
   * --replay` would erase them again, so the caller must say so.
   */
  async stampRestored (restored: ErasedSinceRef[]): Promise<ErasedSinceRef[]> {
    const failed: ErasedSinceRef[] = [];
    if (restored.length === 0) return failed;
    const ledger = this._erasureLedger();
    if (ledger == null) return failed;
    const now = Date.now();
    for (const ref of restored) {
      try {
        if ('error' in ledger) throw new Error(ledger.error);
        const u = ref.unfinished;
        if (u != null) {
          await writeErasureRecord(ledger.kv, ledger.key, {
            userId: u.userId,
            username: u.username,
            startedAt: u.startedAt,
            deletedAt: u.updatedAt,
            trigger: u.trigger ?? 'unknown',
            coreId: this.coreRouting?.coreId ?? null,
            stepsCompleted: u.doneSteps,
            auditMode: this.ledgerConfig?.get('audit:onUserDelete') === 'keep' ? 'keep' : 'erase',
            attempts: u.attempts,
            serverVersion: null,
            restoredAt: now
          });
        } else if (!(await markRestored(ledger.kv, ledger.key, ref.ledgerUserId ?? ref.userId, now))) {
          throw new Error('its record is no longer in the ledger');
        }
      } catch (err: unknown) {
        failed.push(ref);
        this.logger.error(`The erasure record of the restored user ${ref.username} (${ref.userId}) could not be marked restored (${errorMessage(err)}): ` +
          'a later restore of this backup is refused again without --restore-erased, and bin/erasures.js --replay would erase the account');
      }
    }
    return failed;
  }

  /**
   * Withdraw the record of an erasure of `userId` that stopped unfinished: a
   * restored account is not an account to erase. Left in place, the
   * auto-deletion sweep would complete that erasure on the restored account
   * and its CMC background work would stay refused. The record is taken over
   * first (compare-and-set on its last update), so an erasure resumed
   * meanwhile is not cut short: the restore of the account then fails. Only
   * the record of the account restored here is touched. Returns the record
   * withdrawn (as it was before), or null.
   */
  async _withdrawStoppedErasure (userId: string, username: string): Promise<AccountErasureRow | null> {
    if (this.erasures == null) return null;
    const record = await this.erasures.get(userId);
    if (record == null) return null;
    const now = Date.now();
    if (now - record.updatedAt < this.staleErasureMs || !(await this.erasures.claim(userId, record.updatedAt, now))) {
      throw new Error(`User ${username} (${userId}) cannot be restored: an erasure of this account is running now; restore it once that erasure ended.`);
    }
    await this.erasures.delete(userId);
    this.logger.warn(`Restoring user ${username} (${userId}): ${erasureText(record)}, which stopped unfinished, is withdrawn: the restored account is kept`);
    return record;
  }

  /**
   * Put back the erasure records a restore withdrew, once the restore of
   * their account failed or was rolled back (`reason`): the account is left
   * partly restored, and
   * the erasure decided for it must still complete. Every step runs again
   * (the restore wrote files, series and attachments back) and the record
   * keeps its last update, so the auto-deletion sweep completes it at its
   * next pass, and a new restore of the account is not refused as a running
   * erasure. A record of the account written meanwhile is kept. Returns the
   * ids of the records put back.
   */
  async rearmWithdrawnErasures (records: AccountErasureRow[], reason: string): Promise<string[]> {
    return await this._putBackErasures(records, reason, false);
  }

  /**
   * Put back withdrawn erasure records (see `rearmWithdrawnErasures`).
   * `asItWas`: the restore of the account failed before writing anything, so
   * each record is put back unchanged (its done steps, its last update): the
   * sweep resumes the erasure where it stopped. Otherwise every step is to
   * run again.
   */
  async _putBackErasures (records: AccountErasureRow[], reason: string, asItWas: boolean): Promise<string[]> {
    const putBack: string[] = [];
    if (this.erasures == null) return putBack;
    for (const record of records) {
      const what = `Restore of user ${record.username} (${record.userId}) failed (${reason}): ${erasureText(record)}, withdrawn by this restore,`;
      try {
        const row = asItWas ? { ...record, doneSteps: [...record.doneSteps] } : { ...record, doneSteps: [], lastError: `restore failed: ${reason}` };
        if (await this.erasures.insertIfAbsent(row)) {
          putBack.push(record.userId);
          this.logger.error(`${what} is put back` + (asItWas
            ? ' as it was (nothing was restored for the account): the auto-deletion sweep resumes it where it stopped at its next pass'
            : ': the auto-deletion sweep completes it (every step again) at its next pass') +
            ', unless the account is restored again first');
        } else {
          this.logger.error(`${what} is not put back: another erasure of the account is recorded now`);
        }
      } catch (err: unknown) {
        this.logger.error(`${what} could NOT be put back (${errorMessage(err)}): the account is left partly restored and will not be erased; restore it again, or erase it`);
      }
    }
    return putBack;
  }

  /**
   * The accounts of `users` whose username the platform routes to another
   * core, on a multi-core platform: the account lives there, or its erasure
   * there has not completed. Restored here, two cores would hold it, and the
   * other core's deletion or erasure of it would remove the platform rows
   * (routing, unique fields) of the copy restored here.
   */
  async _detectOtherCoreAccounts (users: Array<{ userId: string; username: string }>): Promise<ConflictRef[]> {
    const routing = this.coreRouting;
    if (routing == null || routing.isSingleCore) return [];
    const conflicts: ConflictRef[] = [];
    for (const { userId, username } of users) {
      const coreId = await routing.getUserCore(username);
      if (coreId != null && coreId !== routing.coreId) {
        conflicts.push({ userId, username, kind: 'other-core', reason: otherCoreReason(username, coreId, routing.coreId) });
      }
    }
    return conflicts;
  }

  /**
   * Route `username` to this core, as its registration did: without the row
   * the restored account is not reached (embedded DNS, the other cores) and
   * its name reads as free to the other cores. Before the account's data is
   * written. On a multi-core platform an atomic claim, refused when another
   * core took the name since the check; on a single core written as
   * registration writes it. True when this call created the row (there was
   * none).
   */
  async _claimUserCore (username: string): Promise<boolean> {
    const routing = this.coreRouting;
    if (routing == null) return false;
    const previous = await routing.getUserCore(username);
    if (routing.isSingleCore) {
      await this._warnSingleCoreOverOtherCores();
      if (previous === routing.coreId) return false;
      if (previous != null) {
        this.logger.warn(`Restoring user ${username}: its routing row named core "${previous}", now this core ("${routing.coreId}", a single core)`);
      }
      await routing.setUserCore(username, routing.coreId);
      return previous == null;
    }
    if (!await routing.setUserCoreIfNotExists(username, routing.coreId)) {
      const coreId = await routing.getUserCore(username);
      throw new Error(`User ${username} cannot be restored on this core: ${otherCoreReason(username, coreId ?? 'unknown', routing.coreId)}. ${OTHER_CORE_ADVICE} Nothing was restored for this account.`);
    }
    return previous == null;
  }

  /**
   * Once per restore run on a single core: warn when the platform store lists
   * other available cores. A core of a multi-core platform run with a config
   * that makes it a single core (no `core.url`, no `dns.domain`) would
   * otherwise route the restored accounts to itself without the multi-core
   * checks.
   */
  async _warnSingleCoreOverOtherCores (): Promise<void> {
    if (this.singleCoreStoreChecked) return;
    this.singleCoreStoreChecked = true;
    const routing = this.coreRouting;
    if (routing == null || typeof this.platformDB?.getAllCoreInfos !== 'function') return;
    try {
      const others = (await this.platformDB.getAllCoreInfos())
        .filter((c) => c.available !== false && c.id !== routing.coreId).map((c) => c.id);
      if (others.length > 0) {
        this.logger.warn(`This core runs as a single core ("${routing.coreId}") but the platform store lists other available cores (${others.join(', ')}): ` +
          'the restored accounts are routed to this core, without the multi-core checks. If this core belongs to a multi-core platform, check its configuration (core.url, dns.domain).');
      }
    } catch (err: unknown) {
      this.logger.warn('Listing the cores of the platform store failed: ' + errorMessage(err));
    }
  }

  /** True when this core's users index holds `username`. */
  async _isNameIndexed (username: string): Promise<boolean> {
    try {
      return (await this.usersLocalIndex.getUserId(username)) != null;
    } catch (e) {
      // getUserId throws when not found
      return false;
    }
  }

  /** True when this core's users index holds `userId`. */
  async _isIndexed (userId: string): Promise<boolean> {
    try {
      return (await this.usersLocalIndex.getUsername(userId)) != null;
    } catch (e) {
      // getUsername throws when not found
      return false;
    }
  }

  /**
   * Link the backed-up external ids to their restored accounts, with this
   * platform's tokens. An id held meanwhile by another account or core stays
   * with its holder (counted lost); one of a namespace unknown here is skipped.
   */
  async _restoreExternalIds (pending: ImportedAccount[]): Promise<ExternalIdRestoreSummary> {
    const total = emptyExtIdSummary();
    if (this.externalIds == null) return total;
    for (const { userId, entries } of pending) {
      if (entries.length === 0) continue;
      const summary = await this.externalIds.restoreForUser(userId, entries);
      total.restored += summary.restored;
      total.lost += summary.lost;
      total.namespaceMissing += summary.namespaceMissing;
      total.invalid += summary.invalid;
      if (summary.lost + summary.namespaceMissing + summary.invalid > 0) {
        this.logger.warn(`External ids of user ${userId}: ${summary.restored} restored, ${summary.lost} held by another account or core (not restored), ` +
          `${summary.namespaceMissing} of a namespace unknown here (skipped), ${summary.invalid} malformed (skipped)`);
      }
    }
    if (total.restored + total.lost + total.namespaceMissing + total.invalid > 0) {
      this.logger.info(`External ids: ${total.restored} restored, ${total.lost} lost, ${total.namespaceMissing + total.invalid} skipped`);
    }
    return total;
  }

  /**
   * Reserve again the routable aliases of the restored accounts (their
   * access aliases and former usernames): without them the restored aliased
   * accesses and the endpoints under a former name stop routing, and a former
   * name is free for anyone to register. An alias held meanwhile by another
   * account or core stays with its holder (reported).
   */
  async _restoreAliases (pending: PendingAliases[]): Promise<AliasRestoreSummary> {
    const summary = emptyAliasSummary();
    const withAliases = pending.filter((p) => p.aliases.length > 0);
    if (withAliases.length === 0) return summary;
    const repository = this.usersRepository ?? await require('business/src/users/index.ts').getUsersRepository();
    for (const { userId, username, aliases } of withAliases) {
      const refused = await repository.restoreAliases(username, userId, aliases);
      summary.restored += new Set(aliases).size - refused.length;
      for (const alias of refused) {
        summary.refused.push({ userId, username, alias });
        this.logger.warn(`Alias "${alias}" of user ${username} (${userId}) is held by another account or core: not restored`);
      }
    }
    this.logger.info(`Aliases: ${summary.restored} restored, ${summary.refused.length} held elsewhere (not restored)`);
    return summary;
  }

  async _importEvents (user: UserRef, events: unknown[]) {
    // The engine's events store on the storage layer imports them (the
    // counterpart of the backup's events.exportAll). Called with the events
    // of a backup that holds some: an engine without events.importAll stops
    // the restore rather than drop them silently.
    const eventsStore = this.storageLayer.events;
    if (eventsStore == null || typeof eventsStore.importAll !== 'function') {
      throw new Error(`Restore stopped: the backup holds ${events.length} event(s) of user ${user.id} and this core's storage engine cannot import events (no events.importAll). ` +
        'The account is restored in part (streams, accesses, profile, webhooks); restore it again on a core whose engine imports events.');
    }
    await fromCallback(
      (cb: NodeCallback) => eventsStore.importAll(user, events, cb)
    );
  }

  /**
   * Refuses the restore before anything is cleared or written when an
   * account of `accounts` holds, in the backup, what the import refuses: an
   * id repeated in a collection (streams, accesses, profile, webhooks,
   * events, managed streams and events), two live accesses with one token or
   * with one name, type and device name (a pair an earlier release could
   * store on SQLite), an account-data entry repeated (a password or a field
   * version at one time, a store key); on PostgreSQL, a row holding text it
   * cannot store (`unstorableTextAt`), in the account (its external ids and
   * SSO bindings too when the platform store is PostgreSQL), in the platform
   * rows of `extra.platformRead` and, with `extra.managedRetained`, in the
   * managed data retained for erased accounts; and, without `overwrite`, a
   * row this core already stores for the account under one of the backup's
   * ids (or a live access the backup's would clash with). The error names
   * each such account and the ids. Each account is read from the backup once
   * more by the restore itself.
   */
  async _precheckImports (reader: BackupReaderLike, accounts: Array<{ userId: string; username: string; targetUserId: string }>, opts: RestoreOptions, sourceEngine: string | null,
    extra: { platformRead?: PlatformRead | null; managedRetained?: boolean } = {}): Promise<void> {
    const textRefused = await this._refusesUnstorableText();
    const refused: string[] = [];
    for (const account of accounts) {
      const problems = await this._importProblems(reader, account, opts.overwrite === true, sourceEngine, textRefused);
      if (problems.length > 0) refused.push(`user ${account.username} (${account.userId}): ${problems.join('; ')}`);
    }
    const others: string[] = [];
    if (extra.managedRetained === true && textRefused.managed) others.push(...await this._retainedTextProblems(reader));
    if (extra.platformRead != null && textRefused.platform) {
      const problem = this._platformTextProblem(extra.platformRead);
      if (problem != null) others.push(problem);
    }
    if (refused.length === 0 && others.length === 0) return;
    const parts = [...(refused.length > 0 ? [`for ${refused.length} account(s): ${refused.join(' | ')}`] : []), ...others];
    const text = [...refused, ...others].some((p) => p.includes(UNSTORABLE_TEXT_LABEL));
    throw new Error(`Restore aborted before anything was cleared or written: the backup holds data this core's import refuses, ${parts.join('; and ')}. ` +
      PRECHECK_ADVICE + (text ? ' ' + UNSTORABLE_TEXT_ADVICE : ''));
  }

  /**
   * What the import would refuse in one account of the backup (see
   * `_precheckImports`). `textRefused`: which stores refuse such text (read
   * from the configuration when not given).
   */
  async _importProblems (reader: BackupReaderLike, account: { userId: string; targetUserId: string }, overwrite: boolean, sourceEngine: string | null,
    textRefused?: TextRefusal): Promise<string[]> {
    const userReader = await reader.openUser(account.userId);
    const user = { id: account.targetUserId };
    const problems: string[] = [];
    // Without --overwrite, the rows this core already stores under the
    // backup's ids; read only where reading creates nothing. An account this
    // core indexes is refused without --overwrite by its restore, before
    // anything is written, with its own message.
    const checkStored = !overwrite && !(await this._isIndexed(account.targetUserId)) && await this._mayStoreRows(account.targetUserId);
    const refusal = textRefused ?? await this._refusesUnstorableText();
    const textProblem = (collection: string, found: string[]): void => {
      if (found.length === 0) return;
      // The error names at most 10 items: the log has them all.
      for (const f of found) this.logger.warn(`Restore precheck, user ${account.userId}, ${collection}: ${UNSTORABLE_TEXT_LABEL}: ${f}`);
      problems.push(unstorableTextProblem(collection, found));
    };
    const collections: Array<[string, (() => AsyncIterable<unknown>) | undefined]> = [
      ['streams', userReader.readStreams],
      ['accesses', userReader.readAccesses],
      ['profile', userReader.readProfile],
      ['webhooks', userReader.readWebhooks],
      ['events', userReader.readEvents]
    ];
    for (const [name, read] of collections) {
      if (typeof read !== 'function') continue;
      const items: Array<Record<string, unknown>> = [];
      const unstorable: string[] = [];
      for await (const item of read.call(userReader)) {
        if (refusal.base) collectUnstorableText(item, unstorable);
        // Only what the checks need: events are kept as their id.
        if (item != null && typeof item === 'object') items.push(name === 'events' ? { id: (item as { id?: unknown }).id } : item as Record<string, unknown>);
      }
      textProblem(name, unstorable);
      const repeated = repeatedIds(items);
      if (repeated.length > 0) problems.push(`${name}: id(s) repeated in the backup: ${listIds(repeated)}`);
      if (name === 'accesses') problems.push(...liveAccessClashes(items, []));
      if (checkStored && items.length > 0) {
        const stored = await this._storedRows(name, user);
        const storedIds = new Set(stored.map((s) => s.id));
        const already = [...new Set(items.map((i) => i.id).filter((id): id is string => typeof id === 'string' && storedIds.has(id)))];
        if (already.length > 0) problems.push(`${name}: id(s) already stored on this core for this account: ${listIds(already)} (restore with --overwrite to replace them)`);
        if (name === 'accesses' && stored.length > 0) problems.push(...liveAccessClashes(items, stored).map((p) => p + ' (the first one stored on this core)'));
      }
    }
    for (const [name, read] of [['managed streams', userReader.readManagedStreams], ['managed events', userReader.readManagedEvents]] as const) {
      if (typeof read !== 'function') continue;
      const ids: Array<{ id?: unknown }> = [];
      const unstorable: string[] = [];
      for await (const item of read.call(userReader)) {
        // Refused even where the import would drop the property or skip the
        // account's managed data (a retention record kept here): safe side.
        if (refusal.managed) collectUnstorableText(item, unstorable);
        if (item != null && typeof item === 'object') ids.push({ id: (item as { id?: unknown }).id });
      }
      textProblem(name, unstorable);
      const repeated = repeatedIds(ids);
      if (repeated.length > 0) problems.push(`${name}: id(s) repeated in the backup: ${listIds(repeated)}`);
    }
    // Written to the platform store by the caller once the account is restored.
    if (refusal.platform) {
      for (const [name, read] of [['external ids', userReader.readExternalIds], ['SSO bindings', userReader.readSsoBindings]] as const) {
        if (typeof read !== 'function') continue;
        const unstorable: string[] = [];
        let n = 0;
        for await (const item of read.call(userReader)) collectUnstorableText(item, unstorable, `#${++n}`);
        textProblem(name, unstorable);
      }
    }
    const readAccount = typeof userReader.readAccountData === 'function' ? await userReader.readAccountData() : null;
    if (readAccount != null) {
      let accountData: AccountDataLike;
      try {
        accountData = storeKeyValuesAsValues(readAccount, sourceEngine) as AccountDataLike;
      } catch (err: unknown) {
        problems.push('account data: ' + errorMessage(err));
        return problems;
      }
      const stored = !checkStored || typeof this.userAccountStorage._exportAll !== 'function'
        ? null
        : await this.userAccountStorage._exportAll(account.targetUserId) as AccountDataLike;
      problems.push(...accountDataClashes(accountData, stored));
      if (refusal.base) {
        const where = unstorableTextAt(accountData);
        if (where != null) textProblem('account data', [where]);
      }
    }
    return problems;
  }

  /**
   * Where the managed data a backup retained for erased accounts holds text
   * `unstorableTextAt` finds (record, streams, events), one problem per
   * account id. Checked whole, also for an id the restore would then skip.
   */
  async _retainedTextProblems (reader: BackupReaderLike): Promise<string[]> {
    if (typeof reader.readManagedRetained !== 'function') return [];
    const out: string[] = [];
    for await (const entry of reader.readManagedRetained()) {
      const userId = shownId(entry?.record?.userId);
      const found: string[] = [];
      const where = unstorableTextAt(entry?.record);
      if (where != null) found.push(`retention record (${where})`);
      for await (const stream of entry.readStreams()) collectUnstorableText(stream, found);
      for await (const event of entry.readEvents()) collectUnstorableText(event, found);
      if (found.length === 0) continue;
      for (const f of found) this.logger.warn(`Restore precheck, retained managed data of ${userId}: ${UNSTORABLE_TEXT_LABEL}: ${f}`);
      out.push(`in the managed data retained for erased account ${userId}: ${UNSTORABLE_TEXT_LABEL}, in: ${listIds(found)}`);
    }
    return out;
  }

  /** Where the platform rows of the backup hold text `unstorableTextAt` finds, as one problem, or null. */
  _platformTextProblem (read: PlatformRead): string | null {
    const found: string[] = [];
    for (const entry of read.data) {
      const where = unstorableTextAt(entry);
      if (where != null) found.push(`${shownId(entry.username)} ${shownId(entry.field)} (${where})`);
    }
    for (const entry of [...read.extIdNamespaces, ...read.dnsRecords]) {
      const where = unstorableTextAt(entry);
      if (where != null) found.push(`${shownId(entry.key)} (${where})`);
    }
    if (found.length === 0) return null;
    for (const f of found) this.logger.warn(`Restore precheck, platform rows: ${UNSTORABLE_TEXT_LABEL}: ${f}`);
    return `in the platform rows: ${UNSTORABLE_TEXT_LABEL}, in: ${listIds(found)}`;
  }

  /**
   * Which stores a restore writes on this core refuse the text
   * `unstorableTextAt` finds: PostgreSQL as the base engine, as the engine of
   * the managed store when it is active, and as the platform store.
   */
  async _refusesUnstorableText (): Promise<TextRefusal> {
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const base = config.get('storages:base:engine');
    const managed = config.get('storages:managed:engine') || base;
    return {
      base: base === 'postgresql',
      managed: this.managedStore != null && managed === 'postgresql',
      platform: this.platformDB != null && config.get('storages:platform:engine') === 'postgresql'
    };
  }

  /**
   * Whether this core may store rows for `userId` that reading them would not
   * create: not an erased account's kept directory (its rows are gone, and
   * its files are not opened again), and, on SQLite (per-user files), a user
   * directory that exists.
   */
  async _mayStoreRows (userId: string): Promise<boolean> {
    const userLocalDirectory = require('storage').userLocalDirectory;
    if (await userLocalDirectory.hasErasedMarker(userId)) return false;
    const { getConfig } = require('@pryv/boiler');
    const engine = (await getConfig()).get('storages:base:engine');
    if (engine !== 'sqlite') return true;
    return require('node:fs').existsSync(userLocalDirectory.getPathForUser(userId));
  }

  /** The rows this core stores for `user` in a collection (deletion records and versions included). */
  async _storedRows (collection: string, user: UserRef): Promise<Array<Record<string, unknown>>> {
    const store = this.storageLayer[collection] as (CollectionStore & { exportAll?: (u: UserRef, cb: NodeCallback) => void }) | undefined;
    if (store == null || typeof store.exportAll !== 'function') return [];
    const rows = await fromCallback((cb: NodeCallback) => store.exportAll!(user, cb)) as unknown[];
    return (rows ?? []).filter((r): r is Record<string, unknown> => r != null && typeof r === 'object');
  }

  /**
   * Refuses the restore (nothing written) when the backup holds managed-store
   * data this core cannot take (its managed store is not active), unless
   * `skipManaged`: the data would be lost unnoticed. An account holds managed
   * data in the backup when its manifest entry counts managed streams;
   * `withRetained`: the backup's retained data counts too.
   */
  async _assertManagedRestorable (reader: BackupReaderLike, users: UserManifest[], opts: RestoreOptions, withRetained: boolean): Promise<void> {
    if (this.managedStore != null || opts.skipManaged === true) return;
    const withManaged = users.filter((u) => typeof u.stats?.managedStreams === 'number').map((u) => u.username);
    let retained = false;
    if (withRetained && typeof reader.readManagedRetained === 'function') {
      // One entry is enough: the iterator is closed after it.
      const entries = reader.readManagedRetained()[Symbol.asyncIterator]();
      retained = (await entries.next()).done !== true;
      await entries.return?.();
    }
    if (withManaged.length === 0 && !retained) return;
    throw new Error('Restore aborted: the backup holds managed-store data (' +
      [withManaged.length > 0 ? `${withManaged.length} account(s): ${withManaged.join(', ')}` : null, retained ? 'data retained for erased accounts' : null].filter((s) => s != null).join('; ') +
      ') and the managed store is not active on this core (managedStorage.active). Turn it on, or pass --skip-managed to restore without that data. Nothing was restored.');
  }

  /**
   * Restore an account's managed-store data. Data this core retains under a
   * retention record for the same id (an erased account restored since) is
   * kept as it is and the backup's is not restored: retained data is the
   * platform's, purged only through its own route. Leftovers without a record
   * are replaced, like the account's other data.
   */
  async _restoreManagedUser (userReader: UserReader, userId: string): Promise<void> {
    if (typeof userReader.readManagedStreams !== 'function' || typeof userReader.readManagedEvents !== 'function') return;
    const streams: unknown[] = [];
    for await (const stream of userReader.readManagedStreams()) streams.push(stream);
    if (streams.length === 0) return;
    const store = this.managedStore;
    if (store == null) {
      this.logger.warn(`Managed data of user ${userId} NOT restored (--skip-managed: the managed store is not active on this core)`);
      return;
    }
    if (await store.getRetained(userId) != null) {
      this.logger.warn(`Managed data of user ${userId} NOT restored: this core retains managed data under a retention record for this id (kept as it is; ` +
        'purge it through the retained managed-storage route, then restore the account again with --overwrite, to take the backup\'s)');
      return;
    }
    const events: unknown[] = [];
    for await (const event of userReader.readManagedEvents()) events.push(event);
    await store.purgeUser(userId);
    await store.importUserStreams(userId, streams);
    await store.importUserEvents(userId, events);
  }

  /**
   * Restore the managed data a backup retained for erased accounts. The
   * users index is never touched and no account is created. Skipped,
   * whatever `overwrite` says: an id that is an account of this core (its
   * own data is its account's); an id this core retains data for under a
   * record (retained data is final once retained, so the backup's copy is
   * never newer: it is purged through the retained route, recorded, before
   * a restore may replace it); an id this core holds managed rows for without
   * a record (never purged by inference: the sweep adopts them into
   * retention). The record is written first, so data restored in part is
   * never taken for an account's.
   */
  async _restoreManagedRetained (reader: BackupReaderLike, _opts: RestoreOptions): Promise<ManagedRetainedSummary> {
    const summary = emptyManagedRetainedSummary();
    if (typeof reader.readManagedRetained !== 'function') return summary;
    const store = this.managedStore;
    for await (const entry of reader.readManagedRetained()) {
      const { record } = entry;
      const userId = record?.userId;
      // The id names the account's managed file or rows: one safe segment, never the platform trail's.
      if (!isRestorableUser({ userId, username: 'retained' }) || typeof record.deletedAt !== 'number') {
        throw new Error(`Restore stopped: a retention record of the backup's managed data names an invalid account id ${JSON.stringify(userId)} or no deletion date`);
      }
      if (store == null) {
        summary.skipped.push({ userId, reason: 'the managed store is not active on this core (--skip-managed)' });
        continue;
      }
      if (await this._isIndexed(userId)) {
        summary.skipped.push({ userId, reason: 'an account of this core has this id' });
        continue;
      }
      if (await store.getRetained(userId) != null) {
        summary.skipped.push({ userId, reason: 'this core retains managed data for this id under a retention record (kept: purge it through the retained managed-storage route first to take the backup\'s)' });
        continue;
      }
      const counts = await store.countUserData(userId);
      if (counts.streams > 0 || counts.events > 0) {
        summary.skipped.push({ userId, reason: 'this core holds managed data for this id without a retention record (kept: the sweep adopts it into retention; purge it through the retained managed-storage route first to take the backup\'s)' });
        continue;
      }
      // Deletion records or an empty file only: nothing to keep.
      await store.purgeUser(userId);
      await store.retainUser(userId, record);
      const streams: unknown[] = [];
      for await (const stream of entry.readStreams()) streams.push(stream);
      const events: unknown[] = [];
      for await (const event of entry.readEvents()) events.push(event);
      await store.importUserStreams(userId, streams);
      await store.importUserEvents(userId, events);
      summary.restored.push({ userId, streams: streams.length, events: events.length, hasData: entry.hasData });
      if (!entry.hasData) this.logger.warn(`Retained managed data of erased account ${userId}: no run of the backup holds its data, the retention record alone is restored`);
    }
    for (const s of summary.skipped) this.logger.warn(`Retained managed data of erased account ${s.userId} not restored: ${s.reason}`);
    this.logger.info(`Retained managed data: ${summary.restored.length} erased account(s) restored, ${summary.skipped.length} skipped`);
    return summary;
  }

  /**
   * Imports the backup's audit rows into the restored account's trail; with
   * the audit chain on, the engine links them (origin `restore`). Resolves
   * what the import did (kept for the account's `account.restored` record),
   * null when nothing was imported or the engine does not say.
   */
  async _restoreAudit (targetUserId: string, auditEvents: unknown[]): Promise<ImportFacts | null> {
    // `AuditStorage.forUser` is async (returns Promise<UserAuditDatabase>):
    // awaited, or `.importAllEvents` would be read on a pending Promise.
    if (this.auditStorage == null) return null;
    if (auditEvents.length === 0) return { imported: 0, linked: 0, chained: false, firstSeq: null, lastSeq: null };
    const userAudit = await this.auditStorage.forUser(targetUserId);
    // Every row goes to the restored account's trail: a row naming another
    // account (or the platform trail, a crafted backup) is written under it.
    const rows = auditEvents.map((row) => row != null && typeof row === 'object' && 'user_id' in row ? { ...row, user_id: targetUserId } : row);
    return importResultOf(await userAudit.importAllEvents(rows));
  }

  /**
   * Undo the restore of an account that is not kept (its integrity check
   * failed, `--verify-integrity`). Its data is cleared. An account this
   * restore created is then removed as its deletion removes it: its index
   * entry, its platform rows, its routing row and those of its aliases, its
   * external ids (`'removed'`); without that, the name and the unique values
   * the restore reserved for it stay taken by an account whose data is gone.
   * The deletion leaves to another account what that account holds: only the
   * rows the account owns are removed, and on a multi-core platform a name
   * routed to another core keeps its rows. An account that existed on this
   * core before the restore (`--overwrite`) is only emptied (`'emptied'`): it
   * keeps its platform rows, name, addresses, aliases and routing, which no
   * backup necessarily holds, and is to be restored from a backup of its own.
   * The data is cleared first in both cases: the account deletion does not
   * remove the audit and the series. Under `audit.onUserDelete: keep` the
   * audit trail stays (the records it held before the restore and those the
   * restore added from the backup), unless the account is removed and had no
   * trail before the restore: the trail is then the backup's alone, and goes
   * with the account. No `account.restored` is written for an account rolled
   * back.
   */
  async rollBackAccount (userId: string, username: string): Promise<'removed' | 'emptied'> {
    const removed = this.preExistingAccounts?.has(userId) !== true;
    await this._clearUserData({ id: userId }, userId, username, removed);
    if (!removed) return 'emptied';
    const repository = this.usersRepository ?? await require('business/src/users/index.ts').getUsersRepository();
    await repository.deleteOne(userId, username);
    return 'removed';
  }

  /**
   * Log a WARN when the audit trail kept for `userId` does not have the chain
   * head the backup claims (another record at that seq, or a chain ending
   * below it). Read after the import, which only appends above the kept
   * head. Never blocks the restore: a read that fails says nothing.
   */
  async _warnClaimedHeadDiffers (userId: string, claim: { headSeq: number, headHash: string }): Promise<void> {
    const storage = this.auditStorage;
    if (storage == null) return;
    try {
      const trail = await storage.forUser(userId);
      if (await claimedHeadState(trail, claim) !== 'differs') return;
      const head = typeof trail.auditChainHead === 'function' ? await trail.auditChainHead() : null;
      const what = head != null && head.seq < claim.headSeq ? `the kept chain ends at seq ${head.seq}` : 'another record at that seq';
      this.logger.warn(`Restore of user ${userId}: the backup says the account's audit chain ended at seq ${claim.headSeq} (hash ${claim.headHash.slice(0, 12)}), ` +
        `which the audit trail kept on this core does not have (${what}). The backup was not taken from this trail as it is now (another core, ` +
        'a trail removed and started again since, or the manifest or the trail changed). ' +
        `The restore goes on; verify the trail (bin/audit-chain.js verify --user ${userId})`);
    } catch {
      // Unknown: nothing said.
    }
  }

  /** `audit.onUserDelete: keep`, read now (as the erasure reads it at each erasure). */
  _keepsAuditTrails (): boolean {
    return this.ledgerConfig?.get('audit:onUserDelete') === 'keep';
  }

  /**
   * Under `keep`, whether `userId` has an audit trail on this core now. A
   * file-backed audit: its file is there (opening it would create it).
   * Otherwise: it holds records. A check that fails counts as a trail found
   * (kept, as for any trail).
   */
  async _hasAuditTrail (userId: string): Promise<boolean> {
    const storage = this.auditStorage;
    if (storage == null) return false;
    try {
      if (typeof storage.existingPathForUser === 'function') return require('node:fs').existsSync(storage.existingPathForUser(userId));
      return (await (await storage.forUser(userId)).countEvents()) > 0;
    } catch (err: unknown) {
      this.logger.warn(`Could not tell whether user ${userId} has an audit trail (${errorMessage(err)}): counted as one, kept if the restore is undone`);
      return true;
    }
  }

  /**
   * Clear what the account holds on this core. `accountRemoved`: the account
   * goes too (a roll-back, the cleanup of a failed restore), so under `keep`
   * a trail this restore created goes with it.
   */
  async _clearUserData (user: UserRef, userId: string, username: string, accountRemoved: boolean = false) {
    // Clear all user-scoped stores
    const collections = ['streams', 'accesses', 'profile', 'webhooks'];
    for (const coll of collections) {
      const store = this.storageLayer[coll];
      if (store && typeof store.clearAll === 'function') {
        await fromCallback(
          (cb: NodeCallback) => store.clearAll(user, cb)
        );
      }
    }

    // Clear events
    const eventsStore = this.storageLayer.events;
    if (eventsStore && typeof eventsStore.clearAll === 'function') {
      await fromCallback(
        (cb: NodeCallback) => eventsStore.clearAll(user, cb)
      );
    }

    // Clear account data
    await this.userAccountStorage._clearAll(userId);

    // Clear the account's managed data, never data the core retains under a
    // retention record (an erased account's: the platform's to purge).
    if (this.managedStore != null && await this.managedStore.getRetained(userId) == null) {
      await this.managedStore.purgeUser(userId);
    }

    // Clear attachments
    if (typeof this.eventFiles.removeAllForUser === 'function') {
      await this.eventFiles.removeAllForUser(userId);
    }

    // Clear audit, unless the trails outlive the accounts
    // (`audit.onUserDelete: keep`): a restore then keeps the trail there
    // (the records written since the backup, an erasure's own records) and
    // the import adds the backup's records it lacks. The same for a roll-back
    // and for the cleanup of a failed restore: an operator tool does not
    // remove retained audit records. Except a trail this restore created for
    // an account it now removes: it holds the backup's records only, under
    // an id that is no account of this core.
    const keeps = this._keepsAuditTrails();
    const createdHere = keeps && accountRemoved && this.auditTrailsCreated?.has(userId) === true;
    if (this.auditStorage && keeps && !createdHere) {
      this.logger.info(`audit:onUserDelete=keep: the audit trail of user ${userId} is kept (operator policy)`);
    } else if (this.auditStorage) {
      if (createdHere) this.logger.info(`audit:onUserDelete=keep: the audit trail of user ${userId}, created by this restore, is removed with the account`);
      try {
        await this.auditStorage.deleteUser(userId);
        if (createdHere) this.auditTrailsCreated.delete(userId);
      } catch (e: unknown) {
        this.logger.warn(`Audit clear failed for user ${userId}: ${(e as Error).message}`);
      }
    }

    // Clear series: under the username and each former username the account
    // holds here (the restore writes them all under the username; a namespace
    // left under a former name would be merged in at the next username change).
    if (this.seriesConnection) {
      try {
        const formers = typeof this.usersLocalIndex.getAliasesForId === 'function'
          ? await formerUsernames(this.usersLocalIndex as { getAliasesForId (userId: string): Promise<string[]> }, userId, username)
          : [];
        for (const name of [username, ...formers]) {
          await this.seriesConnection.dropDatabase(seriesNamespace(name));
        }
      } catch (e: unknown) {
        this.logger.warn(`Series clear failed for user ${userId}: ${(e as Error).message}`);
      }
    }
  }

  async _detectConflicts (users: UserManifest[]): Promise<ConflictRef[]> {
    const conflicts: ConflictRef[] = [];
    for (const { userId, username } of users) {
      // Check if username already exists with a different userId
      try {
        const existingId = await this.usersLocalIndex.getUserId(username);
        if (existingId && existingId !== userId) {
          conflicts.push({
            userId,
            username,
            kind: 'username-taken',
            reason: `username "${username}" already exists with userId "${existingId}"`
          });
        }
      } catch (e) {
        // getUserId throws if not found: no conflict
      }

      // Check if userId already exists with a different username
      try {
        const existingUsername = await this.usersLocalIndex.getUsername(userId);
        if (existingUsername && existingUsername !== username) {
          conflicts.push({
            userId,
            username,
            kind: 'userid-renamed',
            reason: `userId "${userId}" already registered as "${existingUsername}"`
          });
        }
      } catch (e) {
        // Not found: no conflict
      }
    }
    return conflicts;
  }

  async _restorePlatform (reader: BackupReaderLike) {
    const platformRead = await this._readPlatform(reader, await this._reservedUsernameCheck());
    await this._writePlatform(platformRead);
  }

  /**
   * Read the platform rows and the register server mappings of a backup, and
   * refuse the restore (nothing written) when one names an invalid or
   * reserved username, as for the manifest. With `accounts`, only their rows
   * and mappings are kept (and checked).
   */
  async _readPlatform (reader: BackupReaderLike, isReserved: (name: string) => boolean, accounts?: Array<{ username: string }>): Promise<PlatformRead> {
    const read: PlatformRead = { data: [], skipped: 0, mappingUsernames: [], defaultCoreId: null, extIdNamespaces: [], erasureLedger: [], dnsRecords: [] };
    if (!this.platformDB) return read;
    const data = read.data;
    const { isNamespaceRowEntry } = await import('platform/src/externalIdIndex.ts');
    const { isDnsRecordEntry } = await import('platform/src/dnsRecordRows.ts');
    for await (const item of await reader.readPlatformData()) {
      if (isNamespaceRowEntry(item)) {
        read.extIdNamespaces.push(item);
        continue;
      }
      if (isDnsRecordEntry(item)) {
        read.dnsRecords.push(item);
        continue;
      }
      if (isErasureLedgerEntry(item)) {
        read.erasureLedger.push(item);
        continue;
      }
      // v1 backups (and old v2 exports) write raw `{key, value}` entries straight from
      // the v1 platform-wide store. `_writePlatform` writes the parsed shape
      // `{username, field, value, isUnique}` (the shape platformDB.exportAll returns):
      // both shapes are bridged here so v1 to v2 migrations restore platform data.
      if (item.username == null && typeof item.key === 'string') {
        const parsed = parseRawPlatformEntry(item as { key: string; value: string });
        if (parsed) data.push(parsed);
        else read.skipped++;
      } else {
        data.push(item as PlatformEntry);
      }
    }
    // v1 enterprise register mappings to v2 user-core rows.
    //
    // The v1 register's `{username}:server` Redis entries are exported to
    // `register/servers.jsonl.gz` by `dev-migrate-v1-v2 export-register.js`.
    // On a v2 multi-core destination each username must have a corresponding
    // `user-core/<username>` row in PlatformDB so the embedded DNS knows
    // which core to route `{username}.{domain}` to. Without this the poll /
    // user-lookup flow returns NXDOMAIN for every restored user.
    //
    // Mapping: the v1 server value is a hostname (e.g. "co1.pryv.me") that
    // no longer exists in v2. The mappings are kept only when the destination
    // has exactly one available core, which they then all name; with none or
    // several, they are not read and no user-core row is written from them.
    try {
      const cores = typeof this.platformDB.getAllCoreInfos === 'function'
        ? await this.platformDB.getAllCoreInfos()
        : [];
      const availableCores = cores.filter((c) => c.available !== false);
      read.defaultCoreId = availableCores.length === 1 ? availableCores[0].id : null;
      if (read.defaultCoreId != null) {
        for await (const mapping of await reader.readServerMappings()) {
          if (typeof mapping.username !== 'string') continue;
          read.mappingUsernames.push(mapping.username);
        }
      }
    } catch (err: unknown) {
      // readServerMappings yields nothing when the backup has no register
      // data; an error here does not fail the whole restore.
      this.logger.warn('Restoring register/ server mappings failed: ' + (err as Error).message);
      read.mappingUsernames = [];
    }
    // The DNS records are the platform's, not an account's: a restore of
    // named accounts leaves them as they are.
    if (accounts != null && read.dnsRecords.length > 0) {
      this.logger.info(`DNS records of the backup: ${read.dnsRecords.length} not written by an account restore (a restore of the whole backup writes the ones absent here)`);
    }
    const kept = accounts != null ? { ...this._platformRowsOf(read, accounts), dnsRecords: [] } : read;
    // In hashed PII mode a row names its owner by a 64-hex token: one safe
    // segment, never a reserved name.
    assertRestorableUsernames(kept.data.map((entry) => entry.username), isReserved, 'platform row(s) of the backup');
    assertRestorableUsernames(kept.mappingUsernames, isReserved, 'register server mapping(s) of the backup');
    return kept;
  }

  /**
   * The part of `read` that belongs to `accounts` (the accounts the restore
   * restored): their platform rows, whose owner is the username in storage
   * form (its token in hashed mode) or in clear (a v1 row), and their
   * register server mappings. The rows of the other accounts the backup
   * holds (skipped accounts, the accounts of other cores) are not written:
   * their current rows are kept. The external-id namespace rows are
   * platform-wide, kept.
   */
  _platformRowsOf (read: PlatformRead, accounts: Array<{ username: string }>): PlatformRead {
    const names = new Set(accounts.map((u) => u.username));
    const ownerNames = new Map<string, string>();
    for (const name of names) {
      ownerNames.set(name, name);
      if (this.coreRouting != null) ownerNames.set(this.coreRouting.hashFor('username', name), name);
    }
    const data = read.data.filter((entry) => ownerNames.has(entry.username));
    const mappingUsernames = read.mappingUsernames.filter((name) => names.has(name));
    const left = read.data.length - data.length + read.mappingUsernames.length - mappingUsernames.length;
    if (left > 0) {
      this.logger.info(`Platform data: ${left} row(s) of accounts this restore does not restore: not written (their current rows are kept)`);
    }
    return { ...read, data, mappingUsernames, ownerNames };
  }

  /**
   * The platform rows to write for the `accounts` restored: each account's
   * rows of the backup; for an account the backup has none of (a backup of
   * single accounts carries no platform rows), the rows its registration
   * writes, built from the account as restored (see `_derivedPlatformRows`).
   */
  async _accountPlatformRows (read: PlatformRead, accounts: AccountRef[], imported: ImportedAccount[]): Promise<PlatformRead> {
    // A read `_readPlatform` already kept to these accounts is not filtered again.
    const rows = read.ownerNames != null ? { ...read, data: [...read.data] } : this._platformRowsOf(read, accounts);
    if (!this.platformDB) return rows;
    const withRows = new Set(rows.data.map((entry) => rows.ownerNames?.get(entry.username)));
    for (const account of accounts) {
      if (withRows.has(account.username)) continue;
      const importedAccount = imported.find((i) => i.userId === account.userId);
      const derived = await this._derivedPlatformRows(account, importedAccount?.verifiedEmails ?? []);
      // The SSO bindings a single-account backup carries, in storage form
      // like the rows of a whole backup (a backup written without them has none).
      const owner = this.coreRouting?.hashFor('username', account.username) ?? account.username;
      const bindings: PlatformEntry[] = (importedAccount?.ssoBindings ?? []).map((b) => ({ username: owner, field: b.field, value: b.value, isUnique: true }));
      if (derived.length + bindings.length === 0) continue;
      rows.data.push(...derived, ...bindings);
      this.logger.info(`Platform rows of user ${account.username}: none in the backup, ${derived.length} derived from the restored account ` +
        `(as its registration writes them), ${bindings.length} SSO binding(s) from its single-account backup`);
    }
    return rows;
  }

  /**
   * The platform rows registration writes for an account, from the account
   * as restored, in storage form: one per indexed account field (its value,
   * or the field's default), unique for the unique fields (its email), and
   * one unique email row per address its email container holds as verified.
   */
  async _derivedPlatformRows (account: AccountRef, verifiedEmails: string[]): Promise<PlatformEntry[]> {
    const hash = (field: string, value: string) => this.coreRouting?.hashFor(field, value) ?? value;
    const owner = hash('username', account.username);
    const fields = await this.userAccountStorage.getAccountFields(account.userId);
    const uniqueFields = new Set<string>(accountStreams.uniqueFieldNames ?? []);
    const rows: PlatformEntry[] = [];
    // By storage form: two spellings of one address (case, spaces) are one
    // row in hashed mode.
    const uniqueRows = new Set<string>();
    const addUnique = (field: string, value: string) => {
      const stored = hash(field, value);
      if (uniqueRows.has(field + '/' + stored)) return;
      uniqueRows.add(field + '/' + stored);
      rows.push({ username: owner, field, value: stored, isUnique: true });
    };
    for (const field of (accountStreams.indexedFieldNames ?? []) as string[]) {
      // The value as registration passes it (not coerced to a string; a
      // non-string unique value fails in hashed mode, as at registration).
      const value = (fields[field] ?? accountStreams.accountMap[accountStreams.toStreamId(field)]?.default) as string;
      if (value == null) continue;
      if (uniqueFields.has(field)) addUnique(field, value);
      else rows.push({ username: owner, field, value, isUnique: false });
    }
    for (const email of verifiedEmails) addUnique(emailsConstants.UNIQUE_FIELD, email);
    return rows;
  }

  /**
   * The `accounts` whose stored email is held by another account now (the
   * address changed hands since the backup): a warning each. The password
   * reset of such an account does not send its mail to that address.
   */
  async _emailsHeldElsewhere (accounts: AccountRef[]): Promise<AccountRef[]> {
    const routing = this.coreRouting;
    const held: AccountRef[] = [];
    if (routing == null) return held;
    const field = emailsConstants.UNIQUE_FIELD;
    for (const { userId, username } of accounts) {
      try {
        const email = await this.userAccountStorage.getAccountField(userId, field);
        if (typeof email !== 'string' || email === '') continue;
        if (!await isEmailHeldByAnother(routing, username, email)) continue;
        held.push({ userId, username });
        this.logger.warn(`The email of ${username} is held by another account: password reset will not send to it until the account's email is changed`);
      } catch (err: unknown) {
        this.logger.warn(`The email of ${username} could not be checked against the platform rows (${errorMessage(err)})`);
      }
    }
    return held;
  }

  /**
   * Write what `_readPlatform` read and checked. A unique value (an email, an
   * SSO binding) held now by another account stays with its holder (counted
   * in `uniqueValuesLost`): written over, the lookups by that value (the
   * core of an account by email, SSO account linking) would answer the
   * restored account.
   */
  async _writePlatform (read: PlatformRead): Promise<{ extIdNamespaceSaltMismatch: string[], uniqueValuesLost: number, dnsRecords: DnsRecordRestoreSummary }> {
    if (!this.platformDB) return { extIdNamespaceSaltMismatch: [], uniqueValuesLost: 0, dnsRecords: emptyDnsRecordRestoreSummary() };
    // Merged before the accounts on a user restore (so the ledger is
    // consulted with them); a platform-only restore merges them here.
    await this._mergeErasureLedger(read);
    const lostFields = new Set<string>();
    const lostOwners = new Set<string>();
    let uniqueValuesLost = 0;
    for (const entry of read.data) {
      if (!entry.isUnique) {
        await this.platformDB.setUserIndexedField(entry.username, entry.field, entry.value);
      } else if ((this.coreRouting != null && await this.coreRouting.isUniqueValueHeldByAnother(entry.username, entry.field, entry.value)) ||
          !await this.platformDB.setUserUniqueFieldIfNotExists(entry.username, entry.field, entry.value)) {
        // Held by another account, also in another spelling (cleartext mode:
        // an email in another case).
        uniqueValuesLost++;
        lostFields.add(entry.field);
        const name = read.ownerNames?.get(entry.username);
        if (name != null) lostOwners.add(name);
      }
    }
    this.logger.info(`Platform data restored: ${read.data.length - uniqueValuesLost} records${read.skipped ? ` (${read.skipped} unsupported keys skipped)` : ''}`);
    if (uniqueValuesLost > 0) {
      this.logger.warn(`Platform data: ${uniqueValuesLost} unique value(s) held by another account (fields: ${[...lostFields].join(', ')}` +
        (lostOwners.size > 0 ? `; of restored accounts: ${[...lostOwners].join(', ')}` : '') + '): kept by their holder, not restored');
    }
    let extIdNamespaceSaltMismatch: string[] = [];
    if (read.extIdNamespaces.length > 0) {
      const { importNamespaceRows } = await import('platform/src/externalIdIndex.ts');
      const ns = await importNamespaceRows(this.platformDB, read.extIdNamespaces);
      extIdNamespaceSaltMismatch = ns.saltMismatch;
      this.logger.info(`External-id namespaces restored: ${ns.imported} written, ${ns.kept} already present${ns.skipped > 0 ? `, ${ns.skipped} malformed skipped` : ''}`);
      if (ns.saltMismatch.length > 0) {
        this.logger.warn(`External-id namespaces kept with a salt that differs from the backup (not overwritten): ${ns.saltMismatch.join(', ')}`);
      }
    }
    // After the account rows: a name an account holds is known.
    const dnsRecords = await this._writeDnsRecords(read.dnsRecords);
    let serverMappingsCount = 0;
    // The accounts restored here are routed to this core (`_claimUserCore`):
    // their mappings never re-route them to another core (the platform's
    // single available core is another one when this core is unavailable).
    const routing = this.coreRouting;
    if (read.ownerNames != null && routing != null && read.defaultCoreId != null &&
        read.defaultCoreId !== routing.coreId && read.mappingUsernames.length > 0) {
      this.logger.warn(`Register server mappings of the restored accounts not written: they name core "${read.defaultCoreId}", ` +
        `the accounts are restored on this core ("${routing.coreId}") and stay routed to it (${read.mappingUsernames.join(', ')})`);
    } else if (read.defaultCoreId != null && read.mappingUsernames.length > 0) {
      try {
        // Write through the Platform hashing layer (not the raw engine) so
        // the user-core key is the HMAC token in hashed mode; otherwise a
        // restored mapping is stored cleartext and `platform.getUserCore`
        // (which hashes the lookup) never finds it.
        const platform = this.coreRouting ?? await require('platform').getPlatform();
        for (const username of read.mappingUsernames) {
          await platform.setUserCore(username, read.defaultCoreId);
          serverMappingsCount++;
        }
      } catch (err: unknown) {
        this.logger.warn('Restoring register/ server mappings failed: ' + (err as Error).message);
      }
    }
    if (serverMappingsCount > 0) {
      this.logger.info(`Register server mappings restored: ${serverMappingsCount} user-core rows written`);
    }
    return { extIdNamespaceSaltMismatch, uniqueValuesLost, dnsRecords };
  }

  /**
   * Write the runtime DNS records of a whole backup that the platform store
   * does not hold; a record present is kept (one with another value is
   * reported). The running cores serve them within their refresh (30 s).
   */
  async _writeDnsRecords (rows: Array<{ key: string, value: string }>): Promise<DnsRecordRestoreSummary> {
    if (rows.length === 0) return emptyDnsRecordRestoreSummary();
    const routing = this.coreRouting;
    const summary = await importDnsRecordRows(this.platformDB, rows, {
      isNameHeldByAccount: typeof routing?.isNameHeldByAccount === 'function' ? (name) => routing.isNameHeldByAccount!(name) : undefined
    });
    this.logger.info(`DNS records restored: ${summary.written.length} written${summary.written.length > 0 ? ' (' + summary.written.join(', ') + ')' : ''}, ` +
      `${summary.kept} already present`);
    if (summary.differing.length > 0) {
      this.logger.warn(`DNS records present here with another value than the backup's, kept (bin/dns-records.js load replaces them): ${summary.differing.join(', ')}`);
    }
    for (const s of summary.skipped) this.logger.warn(`DNS record ${JSON.stringify(s.subdomain)} of the backup not restored: ${s.reason}`);
    return summary;
  }
}

/**
 * Parse a raw platform entry `{key, value}` (as written by v1's platform-wide
 * store) into the canonical shape `{username, field, value, isUnique}` that
 * `_writePlatform` writes.
 *
 * Only handles `user-unique/{field}/{value}` and `user-indexed/{field}/{username}`,
 * the only key types present in v1 platform data. Other key types (user-core,
 * core-info, invitation) are v2-only and have no v1 equivalent; returns null.
 */
function parseRawPlatformEntry (entry: { key: string; value: string }) {
  if (!entry.key.startsWith('user-unique/') && !entry.key.startsWith('user-indexed/')) return null;
  const parsed = parseUserRowEntry(entry);
  // The value (or username) is the rest of the key, `/` included.
  if (parsed.field == null || parsed.value == null || parsed.username == null) return null;
  return parsed;
}

/** What to do with an account the platform routes to another core. */
const OTHER_CORE_ADVICE = 'Restore it on that core; or, to bring it here, back it up there, delete it there (or let its erasure there complete), ' +
  'which frees the name, then restore that backup here. If that core is gone for good, restore on a replacement core that takes its core id, ' +
  'or first move every account of that core to this one (admin route /reg/admin/servers/<that core>/rename/<this core>, which re-points all its routing rows).';

/** What to do with a backup the restore refuses before writing anything (see `_precheckImports`). */
const PRECHECK_ADVICE = 'Nothing was cleared or restored. Two live accesses with one name, type and device name (an earlier release could store such a pair on SQLite): ' +
  'on the core the backup was taken from, rename or delete one access of the pair, then back the account up again and restore that backup. ' +
  'A row repeated in the backup: the backup is damaged, restore another one. A row already stored without --overwrite: restore with --overwrite to replace the account\'s data. ' +
  'A restore of the whole backup restores no account while one is refused.';

/** How a text problem is named in the precheck's error and log lines. */
const UNSTORABLE_TEXT_LABEL = 'text PostgreSQL cannot store';

/** What to do with such text (added to the error when one is found). */
const UNSTORABLE_TEXT_ADVICE = 'Text PostgreSQL cannot store (a NUL character or a lone UTF-16 surrogate, which an earlier release could store on SQLite): ' +
  'on the core the backup was taken from, update the item named with valid text or delete it, then back the account up again and restore that backup. ' +
  'Without that core (it is gone, or the backup is a v1 export): restore the backup on a core whose storage is SQLite (it stores such text as it is), ' +
  'update or delete the items there through the API, back up again and restore that backup here. ' +
  'Each item is named with the first such text found in it, and the error with at most 10 items per collection: the warnings logged list every item.';

/** Text problems found on PostgreSQL: which stores of this core refuse such text (see `RestoreOrchestrator._refusesUnstorableText`). */
type TextRefusal = { base: boolean; managed: boolean; platform: boolean };

/**
 * Where `value` holds text PostgreSQL cannot store, as `a NUL character at
 * <path>` or `a lone UTF-16 surrogate at <path>`, or null. PostgreSQL refuses
 * a NUL in jsonb and text columns, and a lone surrogate in jsonb; a text
 * column stores U+FFFD in its place, so the row would no longer match its
 * integrity. The API refuses both at input; an earlier release could store
 * them on SQLite, and a backup taken there holds them.
 */
function unstorableTextAt (value: unknown): string | null {
  const problem = loneSurrogates.inputProblem(value, { loneSurrogates: true });
  if (problem == null || (problem.kind !== 'nul' && problem.kind !== 'loneSurrogate')) return null;
  return (problem.kind === 'nul' ? 'a NUL character' : 'a lone UTF-16 surrogate') + ' at ' + problem.path;
}

/**
 * Adds `<id> (<where>)` to `out` when `item` holds text `unstorableTextAt`
 * finds; `label` names an item without an id.
 */
function collectUnstorableText (item: unknown, out: string[], label = '(no id)'): void {
  const where = unstorableTextAt(item);
  if (where == null) return;
  const id = item != null && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
  out.push(`${id == null ? label : shownId(id)} (${where})`);
}

/**
 * An id (or a name) of the backup as the precheck shows it: as it is when it
 * is 1 to 64 printable ASCII characters without a space, else quoted with
 * `JSON.stringify` after its first 64 code units, so a crafted id puts no
 * line break, control character or unbounded text in the error or the log.
 */
function shownId (id: unknown): string {
  const text = String(id);
  return /^[\x21-\x7e]{1,64}$/.test(text) ? text : JSON.stringify(text.slice(0, 64)) + (text.length > 64 ? '...' : '');
}

/** The precheck problem of the items of `collection` that hold such text. */
function unstorableTextProblem (collection: string, found: string[]): string {
  return `${collection}: ${UNSTORABLE_TEXT_LABEL}, in: ${listIds(found)}`;
}

/** Ids listed in an error: at most 10, then a count. */
function listIds (ids: string[]): string {
  return ids.slice(0, 10).join(', ') + (ids.length > 10 ? ` and ${ids.length - 10} more` : '');
}

/** The ids `items` hold more than once. */
function repeatedIds (items: Array<{ id?: unknown }>): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of items) {
    if (typeof id !== 'string') continue;
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return [...repeated];
}

/**
 * Live head accesses of `items` that clash with another of `items`, or with
 * one of `stored`: the same token (or token hash), or the same name, type and
 * device name (the unique keys the import enforces on both engines). One line
 * per clash, naming both access ids.
 */
function liveAccessClashes (items: Array<Record<string, unknown>>, stored: Array<Record<string, unknown>>): string[] {
  const isLive = (a: Record<string, unknown>) => a.headId == null && a.deleted == null;
  const keysOf = (a: Record<string, unknown>): Array<[string, string]> => {
    const keys: Array<[string, string]> = [];
    if (typeof a.token === 'string') keys.push(['token:' + a.token, 'one token']);
    if (typeof a.tokenHash === 'string') keys.push(['hash:' + a.tokenHash, 'one token']);
    if (a.name != null && a.type != null) {
      keys.push(['name:' + JSON.stringify([a.name, a.type, a.deviceName ?? null]),
        `name ${JSON.stringify(a.name)}, type ${JSON.stringify(a.type)}, device name ${JSON.stringify(a.deviceName ?? null)}`]);
    }
    return keys;
  };
  const holders = new Map<string, string>();
  for (const a of stored) {
    if (!isLive(a) || typeof a.id !== 'string') continue;
    for (const [key] of keysOf(a)) holders.set(key, a.id);
  }
  const clashes: string[] = [];
  for (const a of items) {
    if (!isLive(a) || typeof a.id !== 'string') continue;
    for (const [key, what] of keysOf(a)) {
      const other = holders.get(key);
      if (other != null && other !== a.id) {
        clashes.push(`accesses ${other} and ${a.id}: both live with ${what}`);
      } else if (stored.length === 0) {
        holders.set(key, a.id);
      }
    }
  }
  return [...new Set(clashes)];
}

/** Account data as the import reads it. */
type AccountDataLike = {
  passwords?: Array<{ time?: unknown }>;
  storeKeyValues?: Array<{ storeId?: unknown; store_id?: unknown; key?: unknown; value?: unknown }>;
  accountFields?: Array<{ field?: unknown; time?: unknown }>;
};

/**
 * Account-data entries the import refuses: repeated in `data` (a password or
 * a field version at one time, a store key), or, `stored` given (no
 * `--overwrite`), already stored.
 */
function accountDataClashes (data: AccountDataLike, stored: AccountDataLike | null): string[] {
  const kinds: Array<[string, (d: AccountDataLike) => string[]]> = [
    ['password(s) at one time', (d) => (d.passwords ?? []).map((p) => String(p.time))],
    ['account field version(s) at one time', (d) => (d.accountFields ?? []).map((f) => JSON.stringify([f.field, f.time]))],
    ['store key(s)', (d) => (d.storeKeyValues ?? []).filter((kv) => kv.value != null).map((kv) => JSON.stringify([kv.storeId ?? kv.store_id, kv.key]))]
  ];
  const problems: string[] = [];
  for (const [what, keysOf] of kinds) {
    const keys = keysOf(data);
    const repeated = repeatedIds(keys.map((id) => ({ id })));
    if (repeated.length > 0) problems.push(`account data: ${what} repeated in the backup: ${listIds(repeated)}`);
    if (stored != null) {
      const storedKeys = new Set(keysOf(stored));
      const already = [...new Set(keys.filter((k) => storedKeys.has(k)))];
      if (already.length > 0) problems.push(`account data: ${what} already stored on this core for this account: ${listIds(already)} (restore with --overwrite to replace them)`);
    }
  }
  return problems;
}

function otherCoreReason (username: string, coreId: string, thisCoreId: string): string {
  return `username "${username}" is routed to core "${coreId}" (this core is "${thisCoreId}")`;
}

/** An erasure record, for a log line: when it started, what decided it, the steps it did. */
function erasureText (record: AccountErasureRow): string {
  return `the erasure of account "${record.username}" started ${new Date(record.startedAt).toISOString()} ` +
    `(trigger ${record.trigger ?? 'unknown'}, steps done: ${record.doneSteps.join(', ') || 'none'})`;
}

function errorMessage (err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * When the backup's data of `userId` was taken (ms): the snapshot of the
 * newest run of a chain that holds the account, else of the backup. Null when
 * the backup does not say.
 */
function snapshotMsOf (manifest: Manifest, userId: string): number | null {
  const perUser = manifest.snapshotBeforeByUser?.[userId];
  const seconds = typeof perUser === 'number' ? perUser : manifest.snapshotBefore;
  if (typeof seconds === 'number' && Number.isFinite(seconds)) return seconds * 1000;
  return typeof manifest.backupTimestamp === 'number' ? manifest.backupTimestamp : null;
}

/** An engine's import result (`AuditImportResult`), or null when it gave none or not of that shape (an older engine resolves void). */
function importResultOf (v: unknown): ImportFacts | null {
  if (v == null || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const count = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) >= 0;
  const seq = (x: unknown): boolean => x === null || (Number.isSafeInteger(x) && (x as number) >= 1);
  if (!count(r.imported) || typeof r.chained !== 'boolean' || !seq(r.firstSeq ?? null) || !seq(r.lastSeq ?? null)) return null;
  return {
    imported: r.imported as number,
    ...(count(r.linked) ? { linked: r.linked as number } : {}),
    chained: r.chained,
    firstSeq: (r.firstSeq ?? null) as number | null,
    lastSeq: (r.lastSeq ?? null) as number | null
  };
}

/** The storage engine that wrote the backup (`config.engine` of its manifest), or null. */
function sourceEngineOf (manifest: Manifest): string | null {
  const engine = manifest.config?.engine;
  return typeof engine === 'string' ? engine : null;
}

/** An erasure after the backup, for a log line or an error. */
function erasedText (ref: ErasedSinceRef): string {
  if (ref.ledgerUserId != null) {
    return `to be restored under the user id ${ref.ledgerUserId}, the id of an account erased on ${new Date(ref.deletedAt).toISOString()} (trigger ${ref.trigger})`;
  }
  const what = ref.unfinished != null
    ? `erased since: an erasure (trigger ${ref.trigger}) started ${new Date(ref.unfinished.startedAt).toISOString()} and stopped unfinished on this core, `
    : `erased on ${new Date(ref.deletedAt).toISOString()} (trigger ${ref.trigger}), `;
  return what + (ref.snapshotBefore != null ? `after this backup (taken ${new Date(ref.snapshotBefore).toISOString()})` : 'after this backup');
}

/** The aliases a backup manifest entry lists (an entry written before aliases were backed up has none). */
function aliasesOf (entry: { aliases?: unknown } | null | undefined): string[] {
  const aliases = entry?.aliases;
  if (aliases == null) return [];
  // Anything else than a list of names is refused by the username check.
  return Array.isArray(aliases) ? aliases : [aliases as string];
}

/**
 * The addresses the email container of an account holds as verified, from
 * its backed-up events (heads only: not a former version, not deleted, not
 * trashed).
 */
function verifiedEmailsOf (events: unknown[]): string[] {
  const emails: string[] = [];
  for (const item of events) {
    const event = item as { streamIds?: unknown; type?: unknown; headId?: unknown; deleted?: unknown; trashed?: unknown; content?: { value?: unknown; status?: unknown } } | null;
    if (event == null || event.type !== emailsConstants.EVENT_TYPE || event.headId != null || event.deleted != null || event.trashed === true) continue;
    if (!Array.isArray(event.streamIds) || !event.streamIds.includes(emailsConstants.CONTAINER_STREAM_ID)) continue;
    const value = event.content?.value;
    if (event.content?.status === emailsConstants.STATUS_VERIFIED && typeof value === 'string' && value !== '') emails.push(value);
  }
  return emails;
}

function emptyAliasSummary (): AliasRestoreSummary {
  return { restored: 0, refused: [] };
}

function emptyManagedRetainedSummary (): ManagedRetainedSummary {
  return { restored: [], skipped: [] };
}

function emptyExtIdSummary (): ExternalIdRestoreSummary {
  return { restored: 0, lost: 0, namespaceMissing: 0, invalid: 0 };
}

type DiscardableStream = { destroy?: () => void; closed?: boolean; on?: (event: string, fn: () => void) => unknown; once?: (event: string, fn: () => void) => unknown };

/** How long `discardStream` waits for a discarded stream to close by default. */
const DISCARD_TIMEOUT_MS = 10_000;
/**
 * Let go of an attachment stream that is not read, and wait until it is
 * closed. A file stream opens its file asynchronously and `destroy()` does
 * not cancel that open: without the wait, the open (and its file descriptor)
 * outlives the restore, and if the file is gone by then (a backup directory
 * removed after the restore) its error is raised with no listener.
 * The wait is bounded (`timeoutMs`): a stream from a reader that never emits
 * `close` must not stall the restore; `onTimeout` reports it.
 */
async function discardStream (stream: unknown, onTimeout: () => void, timeoutMs: number = DISCARD_TIMEOUT_MS): Promise<void> {
  const s = stream as DiscardableStream | null;
  if (s == null || typeof s.destroy !== 'function') return;
  if (s.closed === true || typeof s.once !== 'function' || typeof s.on !== 'function') {
    s.destroy();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve) => {
    // The error of a stream being discarded is not a restore error (e.g. its
    // file gone by the time its open runs): heard here, never raised.
    s.on!('error', () => {});
    s.once!('close', () => resolve());
    timer = setTimeout(() => { onTimeout(); resolve(); }, timeoutMs);
    timer.unref?.();
    s.destroy!();
  });
  clearTimeout(timer);
}

export default RestoreOrchestrator;
export { RestoreOrchestrator };

// Local type aliases for the shapes this orchestrator threads through.
// BackupReaderLike is a structural type: the methods this orchestrator calls
// on a reader (such as storages/interfaces/backup/FilesystemBackupReader.ts).
type UserRef = { id: string };

// Structural slices of the storage handles: the methods this orchestrator
// calls. Tighten further if/when these stores expose formal interfaces.
type CollectionStore = {
  importAll (user: UserRef, items: unknown[], cb: NodeCallback): void;
  clearAll (user: UserRef, cb: NodeCallback): void;
};
type StorageLayerLike = {
  streams: CollectionStore;
  accesses: CollectionStore;
  profile: CollectionStore;
  webhooks: CollectionStore;
  events?: CollectionStore;
  [collection: string]: CollectionStore | undefined;
};
type UsersLocalIndexLike = {
  addUser (username: string, userId: string): Promise<unknown>;
  getUserId (username: string): Promise<string>;
  getUsername (userId: string): Promise<string>;
  getAliasesForId? (userId: string): Promise<string[]>;
  deleteById (userId: string): Promise<unknown>;
};
type UserAccountStorageLike = {
  _importAll (userId: string, data: unknown): Promise<unknown>;
  _exportAll? (userId: string): Promise<unknown>;
  setAccountField (userId: string, field: string, value: unknown, source: string, time: number): Promise<unknown>;
  _clearAll (userId: string): Promise<unknown>;
  getAccountFields (userId: string): Promise<Record<string, unknown>>;
  getAccountField (userId: string, field: string): Promise<unknown>;
};
type EventFilesLike = {
  saveAttachmentFromStream (stream: unknown, userId: string, eventId: string, fileId: string): Promise<unknown>;
  removeAllForUser (userId: string): Promise<unknown>;
};
type AuditStorageLike = {
  forUser (userId: string): Promise<{
    importAllEvents (events: unknown[]): Promise<unknown>;
    countEvents (): number | Promise<number>;
    auditChainHead? (): Promise<AuditChainHead | null>;
    auditChainRows? (afterSeq: number | null, limit: number): Promise<AuditChainRow[]>;
  }>;
  deleteUser (userId: string): Promise<unknown>;
  /** A file-backed audit: the path of the account's audit file, nothing created. */
  existingPathForUser? (userId: string): string;
};
type ErasureRecordsLike = Pick<ErasuresLocalDB, 'get' | 'claim' | 'delete' | 'insertIfAbsent'>;
type SeriesConnectionLike = {
  importDatabase (namespace: string, data: { measurements: unknown[] }): Promise<unknown>;
  dropDatabase (namespace: string): Promise<unknown>;
};
/** `auditChain`: the summary the run wrote (input: checked with `auditChainSummaryOf` before use). */
type UserManifest = { userId: string; username: string; aliases?: unknown; stats?: Record<string, unknown>; auditChain?: unknown };
/** The managed storage's methods the restore calls (storages/interfaces/managedStorage/ManagedStorage.ts). */
type ManagedStoreLike = {
  getRetained (userId: string): Promise<unknown | null>;
  countUserData (userId: string): Promise<{ streams: number, events: number }>;
  retainUser (userId: string, record: Record<string, unknown> & { deletedAt: number }): Promise<void>;
  purgeUser (userId: string): Promise<void>;
  importUserStreams (userId: string, streams: unknown[]): Promise<void>;
  importUserEvents (userId: string, events: unknown[]): Promise<void>;
};
/** The managed data retained for an erased account, as a backup reader yields it. */
type ManagedRetainedEntryLike = {
  record: RetentionRecord;
  hasData: boolean;
  readStreams (): AsyncIterable<unknown>;
  readEvents (): AsyncIterable<unknown>;
};
/** What the restore of the backup's retained managed data did. */
type ManagedRetainedSummary = {
  restored: Array<{ userId: string; streams: number; events: number; hasData: boolean }>;
  skipped: Array<{ userId: string; reason: string }>;
};
/** The aliases of a restored account, reserved after the platform rows. */
type PendingAliases = { userId: string; username: string; aliases: string[] };
type AliasRestoreSummary = { restored: number; refused: Array<{ userId: string; username: string; alias: string }> };
/** An account deleted along a backup chain: not restored. */
type DeletedUserRef = { userId: string; username: string | null; lastRunId: string; deletedBeforeRunId: string };
/**
 * `runs`: the runs of a backup chain the reader merged (absent for one run);
 * `deletedUsers`: the accounts deleted along them, not in `users`.
 */
type Manifest = {
  formatVersion: string;
  backupType: string;
  users: UserManifest[];
  runs?: Array<{ runId: string }>;
  deletedUsers?: DeletedUserRef[];
  /** Unix seconds: data changed after this is not in the backup. */
  snapshotBefore?: number | null;
  /** A chain: per account, the snapshot of the newest run that holds it. */
  snapshotBeforeByUser?: Record<string, number | null>;
  backupTimestamp?: number;
  /** `engine`: the base storage engine of the core that wrote it. */
  config?: { engine?: unknown };
};
/** An account the erasure ledger says was erased after the backup (`snapshotBefore` in ms). */
type ErasedSinceRef = {
  userId: string;
  username: string;
  deletedAt: number;
  trigger: string;
  snapshotBefore: number | null;
  /** Set for an erasure that stopped unfinished on this core (no ledger record yet): its record as it was. */
  unfinished?: AccountErasureRow;
  /** Set when the erased account is the one of the target id of a remapped restore: the id its ledger record is under. */
  ledgerUserId?: string;
};
type ConflictRef = { userId: string; username: string; kind: 'username-taken' | 'userid-renamed' | 'other-core'; reason: string };
/** The platform's name -> core rows and this core's identity (the Platform's methods the restore calls). */
type CoreRoutingLike = {
  readonly coreId: string;
  readonly isSingleCore: boolean;
  getUserCore (username: string): Promise<string | null>;
  setUserCore (username: string, coreId: string): Promise<void>;
  setUserCoreIfNotExists (username: string, coreId: string): Promise<boolean>;
  deleteUserCoreIfValue (username: string, coreId: string): Promise<boolean>;
  /** The storage form of a value (its token in hashed mode, itself otherwise). */
  hashFor (field: string, value: string): string;
  /** True when an account other than `ownerToken` holds the unique value, in any of its spellings (all in storage form). */
  isUniqueValueHeldByAnother (ownerToken: string, field: string, storedValue: string): Promise<boolean>;
  /** Whether an account holds `name`, on any core (not set: not checked). */
  isNameHeldByAccount? (name: string): Promise<boolean>;
};
/** The platform part of a backup, read and checked before anything is written. */
type PlatformRead = {
  data: PlatformEntry[];
  skipped: number;
  mappingUsernames: string[];
  defaultCoreId: string | null;
  extIdNamespaces: Array<{ key: string, value: string }>;
  /** The erasure-ledger rows of the backup (`account-erasure/...`), merged into the live ledger. */
  erasureLedger: Array<{ key: string, value: string }>;
  erasureLedgerMerged?: boolean;
  /** The runtime DNS rows of the backup (`dns-record/...`), written when absent; none for an account restore. */
  dnsRecords: Array<{ key: string, value: string }>;
  /** Owner of a row (storage form or clear) -> username, once filtered to restored accounts. */
  ownerNames?: Map<string, string>;
};
type UserReader = {
  readStreams (): AsyncIterable<unknown>;
  readAccesses (): AsyncIterable<unknown>;
  readProfile (): AsyncIterable<unknown>;
  readWebhooks (): AsyncIterable<unknown>;
  readEvents (): AsyncIterable<unknown>;
  readAttachments (): AsyncIterable<{ eventId: string | null; fileId: string; stream: unknown }>;
  readAccountData (): Promise<{ accountFields?: unknown[], storeKeyValues?: Array<{ value: unknown }>, storeKeyValuesFormat?: number } | null>;
  readAudit (): AsyncIterable<unknown>;
  readSeries (): AsyncIterable<unknown>;
  readExternalIds? (): AsyncIterable<unknown>;
  readSsoBindings? (): AsyncIterable<unknown>;
  readManagedStreams? (): AsyncIterable<unknown>;
  readManagedEvents? (): AsyncIterable<unknown>;
};
/**
 * A restored account, as its import read it: its external ids (`entries`,
 * linked after the platform rows) and the addresses its email container holds
 * as verified (reserved with its platform rows when the backup has none).
 */
type ImportedAccount = { userId: string; entries: unknown[]; verifiedEmails?: string[]; ssoBindings?: SsoBinding[] };
type AccountRef = { userId: string; username: string };
/** What the record of an account's restore says (business/src/auth/accountAudit.ts `AccountRestore`). */
/** An engine's `AuditImportResult`, `linked` absent when the engine does not give it. */
type ImportFacts = Omit<AuditImportResult, 'linked'> & { linked?: number };
type RestoreFacts = { snapshotMs: number | null; target: 'new' | 'existing'; afterErasure: 'completed' | 'unfinished' | null; auditChain?: RestoredAuditChain | null };
type BackupReaderLike = {
  readManifest (): Promise<Manifest>;
  openUser (userId: string): Promise<UserReader>;
  readPlatformData (): AsyncIterable<{ username?: string; field?: string; value?: string; isUnique?: boolean; key?: string }>;
  readServerMappings (): AsyncIterable<{ username: string; server?: string }>;
  /** Optional (feature-detected): the managed data retained for erased accounts. */
  readManagedRetained? (): AsyncIterable<ManagedRetainedEntryLike>;
};
type RestoreOptions = {
  overwrite?: boolean;
  skipPlatform?: boolean;
  skipConflicts?: boolean;
  deleteOnSuccess?: boolean;
  moveOnSuccess?: string;
  remapUserId?: string;
  /** Restore the accounts the erasure ledger says were erased after the backup (refused by default). */
  restoreErased?: boolean;
  /**
   * Leave the erasure records of the accounts restored with `restoreErased`
   * unmarked: the caller marks them (`stampRestored`) once its own checks
   * passed (bin/backup.js, after --verify-integrity).
   */
  deferRestoredStamp?: boolean;
  /** Restore without the backup's managed-store data when this core does not run the managed store (refused otherwise). */
  skipManaged?: boolean;
};
type NodeCallback<T = unknown> = (err: Error | null | undefined, value?: T) => void;
