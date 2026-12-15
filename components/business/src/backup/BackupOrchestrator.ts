/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
import type { Readable } from 'node:stream';
import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { AuditStorage } from '../../../../storages/interfaces/auditStorage/AuditStorage.ts';
import type { UserManifest } from '../../../../storages/interfaces/backup/BackupWriter.ts';
import type { Chain } from '../../../../storages/interfaces/backup/chain.ts';
import type { ExternalIdsService } from '../external-ids/service.ts';
import type { AuditChainSummary } from '../../../../storages/interfaces/auditStorage/auditChain.ts';
const require = createRequire(import.meta.url);
const { readAuditChainSummary } = require('storages/interfaces/auditStorage/auditChain.ts') as typeof import('../../../../storages/interfaces/auditStorage/auditChain.ts');
const { fromCallback } = require('utils');
const timestamp = require('unix-timestamp');
const { sanitize } = require('storages/interfaces/backup/sanitize.ts');
const { sinceByUser, INCREMENTAL_OVERLAP_SECONDS } = require('storages/interfaces/backup/chain.ts');
const { getAPIVersion } = require('middleware/src/project_version.ts');
const { seriesNamespace, formerUsernames } = require('business/src/series/namespace.ts');
const { ssoBindingsOf } = require('./ssoBindings.ts') as typeof import('./ssoBindings.ts');

/**
 * Orchestrates a backup using existing storage layer methods.
 * Reads from StorageLayer, UserAccountStorage, AuditStorage, EventFiles,
 * the series engine, the managed store, the external ids and PlatformDB,
 * and writes to a BackupWriter implementation.
 *
 * ## Consistency model
 *
 * A snapshot timestamp (`snapshotBefore`) is recorded at backup start.
 * Only items whose change time (see `_passesTimestampFilter`) is
 * `<= snapshotBefore` are exported. Writes made during the backup are
 * excluded: the next incremental backup captures them.
 *
 * This allows backing up without freezing user accounts or interrupting
 * the running system.
 *
 * ## Incremental mode
 *
 * When `options.chain` is given (the backup chain this run is appended to),
 * the run is incremental: for each user an earlier run exported, only the
 * items changed (modified or deleted) after that run's `snapshotBefore`
 * minus a one-minute overlap are exported (see `chain.ts`); a user no run
 * exported is exported in full. Profile, account data, external ids, SSO
 * bindings, aliases and series are always exported whole (no timestamps).
 * The writer puts the run in a directory of
 * its own; restore applies the runs in order.
 */
class BackupOrchestrator {
  // Storage handles, modelled by the `*Like` structural interfaces below
  // (the methods this orchestrator actually calls). All set in `init()`.
  storageLayer!: StorageLayerLike;
  usersLocalIndex!: UsersLocalIndexLike;
  userAccountStorage!: UserAccountStorageLike;
  eventFiles!: EventFilesLike;
  platformDB!: PlatformDB;
  auditStorage: AuditStorage | null = null;
  seriesConnection: SeriesConnectionLike | null = null;
  /** The accounts' external ids (not set: none backed up). */
  externalIds: Pick<ExternalIdsService, 'exportForUser'> | null = null;
  /** The storage form of the platform's values (not set: no SSO binding backed up). */
  platform: { hashFor (field: string, value: string): string } | null = null;
  /** The managed store (`:_managed:`) when the platform runs it (not set: no managed data backed up). */
  managedStore: ManagedStoreLike | null = null;
  logger!: Logger;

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
    const { getPlatform } = require('platform');
    this.platform = await getPlatform();
    const { getLogger } = require('@pryv/boiler');
    this.logger = getLogger('backup');
    return this;
  }

  /**
   * Backup all users and platform data (and the managed data retained for
   * erased accounts).
   * @param [options]
   * @param [options.chain] - the backup chain this run is appended to (incremental run)
   *
   * Sessions and password-reset requests are never backed up.
   */
  async backupAllUsers (writer: BackupWriter, options: BackupOptions = {}) {
    const config = await this._getBackupConfig();
    const coreVersion = await getAPIVersion();
    const snapshotBefore = timestamp.now();
    const allUsers = await this.usersLocalIndex.getAllByUsername();
    const userManifests: Array<UserManifest & { since: number | null }> = [];
    const userCount = Object.keys(allUsers).length;

    // Per-user "since" from the chain
    const perUserSince = this._buildPerUserSince(options);

    const isIncremental = options.chain != null;
    this.logger.info(`Starting ${isIncremental ? 'incremental' : 'full'} backup of ${userCount} users (snapshot before ${snapshotBefore})`);

    for (const [username, userId] of Object.entries(allUsers)) {
      // An account deleted since the listing is left out: opening its stores
      // would create its directory and empty databases again (this process
      // does not hear of the erasure), and the run would list an account that
      // no longer exists.
      if (await this.usersLocalIndex.getUsername(userId) == null) {
        this.logger.info(`Skipping user ${username} (${userId}): deleted since the backup started`);
        continue;
      }
      const since = perUserSince[userId] ?? null;
      this.logger.info(`Backing up user: ${username} (${userId})${since != null ? ' (incremental since ' + since + ')' : ''}`);
      const userManifest = await this._backupSingleUser(writer, userId, username, snapshotBefore, since, options);
      userManifests.push({ ...userManifest, since });
    }

    await this._backupPlatform(writer);
    await this._backupManagedRetained(writer, options);

    await writer.writeManifest({
      coreVersion,
      config,
      userManifests,
      backupType: isIncremental ? 'incremental' : 'full',
      snapshotBefore,
      backupTimestamp: Date.now(),
      // The whole core: an account this run does not list no longer exists.
      scope: 'all'
    });

    this.logger.info(`Backup complete: ${userManifests.length} users`);
  }

  /**
   * Backup a single user, with its SSO bindings and no platform rows.
   * Throws when the user id is not in the local index.
   * @param [options] - as for `backupAllUsers`
   */
  async backupUser (userId: string, writer: BackupWriter, options: BackupOptions = {}) {
    const username = await this.usersLocalIndex.getUsername(userId);
    if (username == null) throw new Error(`User ${userId} not found in local index`);
    const config = await this._getBackupConfig();
    const coreVersion = await getAPIVersion();
    const snapshotBefore = timestamp.now();

    const perUserSince = this._buildPerUserSince(options);
    const since = perUserSince[userId] ?? null;
    const isIncremental = options.chain != null;

    this.logger.info(`Starting ${isIncremental ? 'incremental' : 'full'} single-user backup: ${username} (${userId})${since != null ? ' (since ' + since + ')' : ''}`);

    // A single-account backup carries no platform rows: the account's SSO
    // bindings are written with it.
    const userManifest = await this._backupSingleUser(writer, userId, username, snapshotBefore, since, { ...options, withSsoBindings: true });

    await writer.writeManifest({
      coreVersion,
      config,
      userManifests: [{ ...userManifest, since }],
      backupType: isIncremental ? 'incremental' : 'full',
      snapshotBefore,
      backupTimestamp: Date.now(),
      // The account named only: says nothing about the others.
      scope: 'users'
    });

    this.logger.info(`Single-user backup complete: ${username}`);
    return userManifest;
  }

  /**
   * Backup platform data only.
   */
  async backupPlatform (writer: BackupWriter) {
    await this._backupPlatform(writer);
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  /**
   * Build a { userId: since } map (unix seconds) from the chain this run is
   * appended to: the `snapshotBefore` of the latest run that exported the
   * user, minus the overlap. Not the previous run's per-user
   * `backupTimestamp`: that is its close time, after its export, while that
   * run exported only what was changed up to its `snapshotBefore`.
   */
  _buildPerUserSince (options: BackupOptions): Record<string, number> {
    if (options.chain == null) return {};
    return sinceByUser(options.chain);
  }

  /**
   * Write one account's collections, attachments, managed data, account
   * data, external ids, SSO bindings (`options.withSsoBindings`), audit and
   * series, then close its writer.
   * @param snapshotBefore - unix timestamp: only export items changed <= this
   * @param since - for incremental: only export items changed > this
   */
  async _backupSingleUser (writer: BackupWriter, userId: string, username: string, snapshotBefore: number, since: number | null, options: BackupOptions) {
    const userWriter = await writer.openUser(userId, username);
    const user = { id: userId };

    // Streams
    const rawStreams = await fromCallback(
      (cb: NodeCallback) => this.storageLayer.streams.exportAll(user, cb)
    );
    const streams = this._filterByTimestamp(rawStreams, snapshotBefore, since, 'streams');
    await userWriter.writeStreams(streams.map(sanitize));

    // Accesses
    const rawAccesses = await fromCallback(
      (cb: NodeCallback) => this.storageLayer.accesses.exportAll(user, cb)
    );
    const accesses = this._filterByTimestamp(rawAccesses, snapshotBefore, since, 'accesses');
    await userWriter.writeAccesses(accesses.map(sanitize));

    // Profile (no timestamps: always full export)
    const profile = await fromCallback(
      (cb: NodeCallback) => this.storageLayer.profile.exportAll(user, cb)
    );
    this._assertArray(profile, 'profile', userId);
    await userWriter.writeProfile(profile.map(sanitize));

    // Webhooks
    const rawWebhooks = await fromCallback(
      (cb: NodeCallback) => this.storageLayer.webhooks.exportAll(user, cb)
    );
    const webhooks = this._filterByTimestamp(rawWebhooks, snapshotBefore, since, 'webhooks');
    await userWriter.writeWebhooks(webhooks.map(sanitize));

    // Events: streamed end-to-end when the engine supports it. The export
    // source (async iterable, or an array on engines without a streamed
    // producer), the timestamp filter and sanitize run as a lazy pipeline, so
    // at most one event is materialized at a time on the way to the writer.
    // Attachment refs are collected during that single pass (from the filtered,
    // pre-sanitize event) and backed up afterwards.
    const eventsSource = await this._exportEvents(userId);
    const attachmentRefs: Array<{ eventId: string; fileIds: string[] }> = [];
    const eventsPipeline = this._exportPipeline(
      eventsSource, snapshotBefore, since, 'events',
      (event) => this._collectAttachmentRefs(event, attachmentRefs)
    );
    await userWriter.writeEvents(eventsPipeline);

    // Attachments: only for events in this backup (refs collected above)
    await this._backupAttachments(userWriter, userId, attachmentRefs);

    // Managed store: the account's streams and events there, same filter.
    await this._backupManagedUser(userWriter, userId, snapshotBefore, since);

    // Account data (no timestamps: always full export)
    const accountData = await this.userAccountStorage._exportAll(userId);
    await userWriter.writeAccountData(accountData);

    // External ids (no timestamps: every run writes all of them, so a release
    // since an earlier run is not undone by the restore). The blinded values
    // are claim credentials: never logged.
    if (this.externalIds != null) {
      await userWriter.writeExternalIds(await this.externalIds.exportForUser(userId));
    }

    // SSO bindings (no timestamps: every run writes all of them, so a binding
    // released since an earlier run is not brought back by the restore).
    if (options.withSsoBindings === true && this.platformDB != null && this.platform != null) {
      const rows = await this.platformDB.getAllForUser(this.platform.hashFor('username', username));
      await userWriter.writeSsoBindings(ssoBindingsOf(rows));
    }

    // Audit (optional): skipped when no engine declares auditStorage; an
    // export that throws fails the backup (a silent warning would hide a
    // trail that is not backed up).
    //
    // The audit export returns raw engine rows: converters are bypassed for
    // round-trip parity with importAllEvents. Those rows are timestamp
    // filtered like every other collection: their columns are named `time`,
    // `created` and `modified` on both engines, the fields the filter reads,
    // so audit is bounded by `snapshotBefore` and, on an incremental run, by
    // `since`.
    let auditChain: AuditChainSummary | null = null;
    if (this.auditStorage) {
      const userAudit = await this.auditStorage.forUser(userId);
      // Prefer the streamed producer (bounded memory) when the audit engine
      // offers it; otherwise fall back to the full array. Either way the rows
      // flow through the same lazy filter+sanitize pipeline, and through the
      // same timestamp predicate as every other collection.
      const auditSource = typeof userAudit.exportAllEventsStreamed === 'function'
        ? userAudit.exportAllEventsStreamed()
        : await userAudit.exportAllEvents();
      const auditPipeline = this._exportPipeline(auditSource, snapshotBefore, since, 'audit');
      await userWriter.writeAudit(auditPipeline);
      // The audit chain of the account as found right after its export (the
      // chain's own tables are not backed up): kept in the run's manifest,
      // covered by its signature. A read that fails costs the summary only.
      try {
        auditChain = await readAuditChainSummary(userAudit);
      } catch (e: unknown) {
        this.logger.warn(`Audit chain summary not read for user ${userId}: ${(e as Error).message}`);
      }
    }

    // Routable aliases (minted access aliases and former usernames): not in
    // any collection above, but the restored accesses and the apps holding
    // endpoints under a former name need them to route again. Always the full
    // set, on an incremental run too (restore takes the newest entry).
    const aliases = typeof this.usersLocalIndex?.getAliasesForId === 'function'
      ? await this.usersLocalIndex.getAliasesForId(userId)
      : [];

    // Series (optional: skipped when no series engine is configured). Written whenever
    // the export returns, an empty list included: series are a
    // whole-collection file, and restore takes the newest run that has it, so
    // a run without the file would bring back the series of an earlier run.
    // A failed export writes nothing (it is not an empty one): the earlier
    // run's series then stand.
    // Every namespace of the account: its username's and those of its former
    // usernames (points a change could not move, or written before changes
    // moved them). Restore writes them all under the username, in this order:
    // the username's own points last, so they win on a clash at restore (on
    // InfluxDB the move does the opposite: it keeps the moved point).
    if (this.seriesConnection) {
      try {
        const names = [...await formerUsernames({ getAliasesForId: async () => aliases }, userId, username), username];
        const measurements: unknown[] = [];
        for (const name of names) {
          const seriesData = await this.seriesConnection.exportDatabase(seriesNamespace(name));
          measurements.push(...(seriesData.measurements ?? []));
        }
        await userWriter.writeSeries(measurements);
      } catch (e: unknown) {
        this.logger.warn(`Series export failed for user ${userId}: ${(e as Error).message}`);
      }
    }

    const userManifest = await userWriter.close();
    return { ...userManifest, aliases, ...(auditChain != null ? { auditChain } : {}) };
  }

  /**
   * Filter an array by snapshot and incremental timestamps, with the
   * predicate of `_passesTimestampFilter`. Throws when `items` is not an
   * array.
   *
   * @param snapshotBefore - unix timestamp (seconds)
   * @param since - unix timestamp (seconds), null for full backup
   */
  _filterByTimestamp (items: unknown, snapshotBefore: number, since: number | null, source: string = 'items') {
    this._assertArray(items, source);
    return (items as Array<{ modified?: number; created?: number; time?: number }>)
      .filter((item) => this._passesTimestampFilter(item, snapshotBefore, since));
  }

  // Single source of truth for the snapshot/incremental predicate, shared by
  // the array path (_filterByTimestamp) and the streaming path (_exportPipeline)
  // so the two can never drift.
  //
  // - `snapshotBefore`: exclude items changed after backup start (consistency)
  // - `since`: for incremental, only include items changed after the previous backup
  // The change time of an item is the later of `modified` and `deleted` (a
  // deletion keeps the item's earlier `modified`, and must reach the next
  // incremental run), else `created`, else `time`. Items without any are
  // always included (e.g. profile data).
  _passesTimestampFilter (item: unknown, snapshotBefore: number, since: number | null): boolean {
    const it = item as { modified?: unknown; deleted?: unknown; created?: number; time?: number };
    const changes = [it.modified, it.deleted].filter((t): t is number => typeof t === 'number' && t > 0);
    const ts = changes.length > 0 ? Math.max(...changes) : (it.created || it.time);
    if (ts == null) return true; // no timestamp: always include
    if (ts > snapshotBefore) return false;
    if (since != null && ts <= since) return false;
    return true;
  }

  // Defensive check. Storage-layer export methods are typed to return arrays,
  // but a shape drift in any of the underlying `exportAll`/`exportAllEvents`
  // (e.g. a wrapper change returning `{rows}` or `{data}` instead of a bare
  // array) would surface as a cryptic "items.filter is not a function" with
  // no hint about which collection. Throw a clear, localized message instead.
  _assertArray (items: unknown, source: string, userId?: string): asserts items is unknown[] {
    if (!Array.isArray(items)) {
      const ctx = userId ? ` (user ${userId})` : '';
      const got = items == null ? String(items) : `${typeof items}${typeof items === 'object' ? ` keys=[${Object.keys(items).slice(0, 5).join(',')}]` : ''}`;
      throw new Error(
        `Backup export shape mismatch: expected array from "${source}"${ctx}, got ${got}. ` +
        'Likely a storage-layer return-shape drift; check the engine\'s exportAll implementation.'
      );
    }
  }

  // Streaming counterpart of _assertArray: the pipeline accepts an array or any
  // (sync/async) iterable. Same intent: a clear, collection-named error when a
  // producer's return shape drifts (e.g. a `{rows}` result object) instead of a
  // cryptic failure deep in `for await`.
  _assertIterable (items: unknown, source: string, userId?: string): void {
    if (Array.isArray(items)) return;
    const asIter = items as { [Symbol.iterator]?: unknown; [Symbol.asyncIterator]?: unknown } | null;
    if (asIter != null && (typeof asIter[Symbol.asyncIterator] === 'function' || typeof asIter[Symbol.iterator] === 'function')) return;
    const ctx = userId ? ` (user ${userId})` : '';
    const got = items == null ? String(items) : `${typeof items}${typeof items === 'object' ? ` keys=[${Object.keys(items as object).slice(0, 5).join(',')}]` : ''}`;
    throw new Error(
      `Backup export shape mismatch: expected array or iterable from "${source}"${ctx}, got ${got}. ` +
      'Likely a storage-layer return-shape drift; check the engine\'s exportAll implementation.'
    );
  }

  // Lazy export pipeline: filter by timestamp (shared predicate) then sanitize,
  // yielding one item at a time so no full copy is materialized. Accepts an
  // array or an (async) iterable as source. `onItem` (optional) observes each
  // item that PASSES the filter, BEFORE sanitize: used to collect attachment
  // refs from the pre-sanitize event shape.
  async * _exportPipeline (source: unknown, snapshotBefore: number, since: number | null, sourceName: string, onItem?: (item: unknown) => void): AsyncGenerator<unknown> {
    this._assertIterable(source, sourceName);
    for await (const item of source as AsyncIterable<unknown> | Iterable<unknown>) {
      if (!this._passesTimestampFilter(item, snapshotBefore, since)) continue;
      if (onItem) onItem(item);
      yield sanitize(item);
    }
  }

  // Collect attachment refs from a filtered, PRE-sanitize event: exactly the
  // population the events pipeline writes. Kept to ids only, so memory is
  // O(#attachments) rather than O(#events).
  _collectAttachmentRefs (event: unknown, refs: Array<{ eventId: string; fileIds: string[] }>): void {
    const e = event as { id: string; attachments?: Array<{ id?: string }> };
    if (!Array.isArray(e.attachments)) return;
    const fileIds = e.attachments.map((att) => att.id).filter((id): id is string => !!id);
    if (fileIds.length > 0) refs.push({ eventId: e.id, fileIds });
  }

  async _exportEvents (userId: string) {
    // Events are engine-private (shared table on PG, per-user file on
    // SQLite), so the engine's storageLayer.events store owns the export.
    // exportAll returns canonical (camelCase) event objects, the exact
    // shape events.importAll consumes on restore. Querying the engine's
    // database directly here is wrong twice over: pg's query() resolves to
    // a {command,rowCount,oid,rows,fields} result object (not an array),
    // and raw snake_case rows don't round-trip through importAll.
    const eventsStore = this.storageLayer.events;
    if (!eventsStore || typeof eventsStore.exportAll !== 'function') {
      this.logger.warn(`Events export skipped for user ${userId}: storage engine exposes no events.exportAll`);
      return [];
    }
    // Prefer the streaming producer (bounded memory) when the engine offers it;
    // it yields the same canonical events as exportAll, one at a time.
    if (typeof eventsStore.exportAllStreamed === 'function') {
      return eventsStore.exportAllStreamed({ id: userId });
    }
    const events = await fromCallback(
      (cb: NodeCallback) => eventsStore.exportAll({ id: userId }, cb)
    );
    return events || [];
  }

  async _backupAttachments (userWriter: UserWriter, userId: string, refs: Array<{ eventId: string; fileIds: string[] }>) {
    for (const ref of refs) {
      for (const fileId of ref.fileIds) {
        try {
          const stream = await this.eventFiles.getAttachmentStream(userId, ref.eventId, fileId);
          await userWriter.writeAttachment(ref.eventId, fileId, stream);
        } catch (e: unknown) {
          this.logger.warn(`Attachment backup failed: event=${ref.eventId} file=${fileId}: ${(e as Error).message}`);
        }
      }
    }
  }

  /**
   * The account's data in the managed store, when the store is active and
   * the account holds some (a stream row, a deletion record included: no
   * event exists without a stream). Filtered like the account's own
   * collections (snapshot, and `since` on an incremental run).
   */
  async _backupManagedUser (userWriter: UserWriter, userId: string, snapshotBefore: number, since: number | null) {
    const store = this.managedStore;
    if (store == null) return;
    const rawStreams = await store.exportUserStreams(userId);
    if (rawStreams.length === 0) return;
    if (typeof userWriter.writeManagedStreams !== 'function' || typeof userWriter.writeManagedEvents !== 'function') {
      this.logger.warn(`Managed data of user ${userId} NOT backed up: the backup writer does not support the managed store`);
      return;
    }
    const streams = this._filterByTimestamp(rawStreams, snapshotBefore, since, 'managed streams');
    await userWriter.writeManagedStreams(streams.map(sanitize));
    await userWriter.writeManagedEvents(this._exportPipeline(store.exportUserEvents(userId), snapshotBefore, since, 'managed events'));
  }

  /**
   * The managed data the core retains for erased accounts (a whole-core run
   * only): every retention record, and the data of each record written since
   * the previous whole-core run of the chain (all of them on a full run).
   * Retained data is never written again once retained, so an earlier run's
   * copy stands; a record rewritten (an erasure resumed, a restore) is
   * written again with its data. Not filtered by the snapshot: a record is
   * complete once written.
   */
  async _backupManagedRetained (writer: BackupWriter, options: BackupOptions) {
    const store = this.managedStore;
    if (store == null) return;
    const records = await store.listRetained();
    if (typeof writer.writeManagedRetainedRecords !== 'function' || typeof writer.writeManagedRetainedData !== 'function') {
      if (records.length > 0) this.logger.warn(`Retained managed data of ${records.length} erased account(s) NOT backed up: the backup writer does not support the managed store`);
      return;
    }
    const since = this._retainedSince(options);
    let written = 0;
    for (const record of records) {
      const changedAt = Math.max(record.retainedAt ?? 0, record.deletedAt);
      if (since != null && changedAt <= since) continue;
      const streams = (await store.exportUserStreams(record.userId)).map(sanitize);
      await writer.writeManagedRetainedData(record.userId, streams, this._exportPipeline(store.exportUserEvents(record.userId), Infinity, null, 'retained managed events'));
      written++;
    }
    await writer.writeManagedRetainedRecords(records);
    this.logger.info(`Retained managed data: ${records.length} record(s), data of ${written} written by this run`);
  }

  /**
   * The time after which a retention record's data is written by this run:
   * the snapshot of the latest whole-core run of the chain, minus the
   * overlap; null (every record's data) on a full run, or when no earlier
   * run covered the whole core.
   */
  _retainedSince (options: BackupOptions): number | null {
    if (options.chain == null) return null;
    let since: number | null = null;
    for (const run of options.chain.runs) {
      if (run.scope === 'all' && typeof run.snapshotBefore === 'number') since = run.snapshotBefore - INCREMENTAL_OVERLAP_SECONDS;
    }
    return since;
  }

  async _backupPlatform (writer: BackupWriter) {
    if (!this.platformDB) return;
    const platformData: unknown[] = await this.platformDB.exportAll();
    // External-id namespace rows (with their salts): `ext-id/` rows are not
    // backed up, each core's reconcile rebuilds them from its local table.
    const { exportNamespaceRows } = await import('platform/src/externalIdIndex.ts');
    platformData.push(...await exportNamespaceRows(this.platformDB));
    // The erasure ledger: a platform rebuilt from this backup keeps the proof
    // of the erasures made before it (merged at restore, never removed).
    const { exportErasureLedgerRows } = await import('business/src/erasureLedger/index.ts');
    platformData.push(...await exportErasureLedgerRows(this.platformDB));
    // The runtime DNS records (the bare domain's row `@` included), without
    // the transient ACME challenge rows: a platform rebuilt from this backup
    // serves them again instead of each core's files.
    const { exportDnsRecordRows } = await import('platform/src/dnsRecordRows.ts');
    platformData.push(...await exportDnsRecordRows(this.platformDB));
    await writer.writePlatformData(platformData);
  }

  async _getBackupConfig () {
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    return {
      engine: this.storageLayer.engine,
      domain: config.get('dnsLess:publicUrl') || config.get('service:domain') || 'unknown'
    };
  }
}

export default BackupOrchestrator;
export { BackupOrchestrator };

// Local type aliases mirroring RestoreOrchestrator's shapes. BackupWriter is
// a structural type: the methods this orchestrator calls on a writer (such as
// storages/interfaces/backup/FilesystemBackupWriter.ts).
type UserRef = { id: string };

// Structural slices of the storage handles: the methods this orchestrator
// calls. Tighten further if/when these stores expose formal interfaces.
type ExportStore = {
  exportAll (user: UserRef, cb: NodeCallback): void;
  // Optional streaming producer: yields the same items as exportAll, one at a
  // time, for bounded-memory backup. The orchestrator feature-detects it.
  exportAllStreamed? (user: UserRef): AsyncIterable<unknown>;
};
type StorageLayerLike = {
  streams: ExportStore;
  accesses: ExportStore;
  profile: ExportStore;
  webhooks: ExportStore;
  events?: ExportStore;
  engine: string;
};
type UsersLocalIndexLike = {
  getAllByUsername (): Promise<Record<string, string>>;
  getUsername (userId: string): Promise<string | undefined>;
  getAliasesForId? (userId: string): Promise<string[]>;
};
type UserAccountStorageLike = {
  _exportAll (userId: string): Promise<unknown>;
};
type EventFilesLike = {
  getAttachmentStream (userId: string, eventId: string, fileId: string): Promise<Readable>;
};
type SeriesConnectionLike = {
  exportDatabase (namespace: string): Promise<{ measurements?: unknown[] }>;
};
type BackupOptions = {
  /** The backup chain this run is appended to: an incremental run. */
  chain?: Chain | null;
  /** Write the account's SSO bindings with it (a single-account backup). */
  withSsoBindings?: boolean;
};
type UserWriter = {
  writeStreams (items: unknown[]): Promise<void>;
  writeAccesses (items: unknown[]): Promise<void>;
  writeProfile (items: unknown[]): Promise<void>;
  writeWebhooks (items: unknown[]): Promise<void>;
  writeEvents (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeAttachment (eventId: string, fileId: string, stream: Readable): Promise<void>;
  writeAccountData (data: unknown): Promise<void>;
  writeAudit (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeSeries (items: unknown[]): Promise<void>;
  writeExternalIds (items: unknown[]): Promise<void>;
  writeSsoBindings (items: unknown[]): Promise<void>;
  /** Optional (feature-detected): the account's managed-store data. */
  writeManagedStreams? (items: unknown[]): Promise<void>;
  writeManagedEvents? (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  close (): Promise<UserManifest>;
};
type BackupWriter = {
  openUser (userId: string, username: string): Promise<UserWriter>;
  writePlatformData (data: unknown): Promise<void>;
  /** Optional (feature-detected): the managed data retained for erased accounts. */
  writeManagedRetainedData? (userId: string, streams: unknown[], events: AsyncIterable<unknown> | unknown[]): Promise<{ streams: number, events: number }>;
  writeManagedRetainedRecords? (records: unknown[]): Promise<void>;
  writeManifest (manifest: unknown): Promise<void>;
};
/** The managed storage's methods the backup calls (storages/interfaces/managedStorage/ManagedStorage.ts). */
type ManagedStoreLike = {
  exportUserStreams (userId: string): Promise<unknown[]>;
  exportUserEvents (userId: string): AsyncIterable<unknown>;
  listRetained (): Promise<Array<{ userId: string, deletedAt: number, retainedAt?: number }>>;
};
type NodeCallback<T = unknown> = (err: Error | null | undefined, value?: T) => void;
