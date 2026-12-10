/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ConfigLike as Config, Logger } from '@pryv/boiler';
import type { DeletionObjection } from './deletionTeardown.ts';
import type { AccountErasureRow } from 'storages/interfaces/baseStorage/ErasuresLocalDB.ts';
import { erasureLedgerConfig } from '../erasureLedger/config.ts';
import { writeErasureRecord, ledgerKey, usernameHash } from '../erasureLedger/index.ts';
import { settleManagedData, managedRetentionConfig } from '../managedStorage/retention.ts';
import type { ManagedDataOutcome, ManagedRetentionStore } from '../managedStorage/retention.ts';
import { recordAccountDeleted as writeAccountDeletedRecord } from './accountAudit.ts';
import { scrubAccountNames } from '../admin/accountNames.ts';
const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const fs = require('fs');
const path = require('path');
const { getUsersRepository } = require('business/src/users/index.ts');
const { accountSeriesNamespaces, seriesNamespace } = require('business/src/series/namespace.ts');
const { runDeletionTeardownSteps, runDeletionGuards } = require('business/src/auth/deletionTeardown.ts');
const { storedWebhookIds, signalWebhooksStopped } = require('business/src/webhooks/accountSignals.ts') as typeof import('../webhooks/accountSignals.ts');
const errors = require('errors').factory;
const cache = require('cache').default;
const { isAdminKeyInFullScope } = require('middleware/src/isAdminKey.ts');
const { lockdownRefusal } = require('business/src/admin/lockdown.ts') as typeof import('../admin/lockdown.ts');
const { getLogger } = require('@pryv/boiler');
const { setAuditAccessId, AuditAccessIds } = require('audit/src/MethodContextUtils.ts');
const setAdminAuditAccessId = setAuditAccessId(AuditAccessIds.ADMIN_TOKEN);

type MethodContext = {
  user: { id: string; username: string };
  access?: { id?: string; isPersonal? (): boolean };
  authorizationHeader?: string;
  source?: { ip?: string };
  // Set by deleteHFData, read again by dropHFDataAgain (the alias index that
  // lists them is gone by then).
  seriesNamespaces?: string[];
  deletionByAdmin?: boolean;
  // The record of the call in the platform trail: who asked, which account.
  auditIntegrityPayload?: unknown;
  // What decided an erasure run outside auth.delete (eraseAccount).
  erasureTrigger?: string;
  // The record of the erasure in progress (openErasureRecord).
  erasure?: AccountErasureRow;
  // Set by eraseAccount({ resumeOnly }): complete an unfinished erasure, never
  // start one. openErasureRecord sets `erasureNothingToResume` when there is
  // no record of one to take over (the account was restored, or another
  // erasure holds the record, meanwhile).
  erasureResumeOnly?: boolean;
  erasureNothingToResume?: boolean;
  // Names of the account that another account holds since an earlier attempt
  // freed them (a resumed erasure): their series and rows are not this one's.
  foreignNames?: Set<string>;
  erasureHeartbeat?: ReturnType<typeof setInterval>;
  // The updates of the record (steps, heartbeat), run one at a time.
  erasureWrites?: Promise<unknown>;
  // Set once the record is no longer this erasure's: withdrawn by a restore,
  // or taken over by an erasure that found this one stopped.
  erasureLost?: boolean;
  // Set by retainManagedData (this run), read by writeErasureLedger.
  managedData?: ManagedDataOutcome;
};
type StepFn = (context: MethodContext, params: unknown, result: ResultBag, next: Next) => unknown;
type StepName = 'runTeardownSteps' | 'recordAccountDeleted' | 'deleteUserFiles' | 'deleteHFData' | 'deleteAttachments' | 'deleteAuditDataStorage' | 'deleteUser' | 'deleteAuditDataStorageAgain' | 'deleteAuditData' | 'deleteAttachmentsAgain' | 'retainManagedData' | 'dropHFDataAgain' | 'writeErasureLedger';

/** The managed store of this core, when mounted (`managedStorage.active` at boot). */
function managedStore (): ManagedRetentionStore | null {
  return (require('storages').managedStore as ManagedRetentionStore | null | undefined) ?? null;
}

// The series namespaces of `namespaces` whose name is not held by another
// account (see MethodContext.foreignNames).
function ownNamespaces (context: MethodContext, namespaces: string[]): string[] {
  const foreign = context.foreignNames;
  if (foreign == null || foreign.size === 0) return namespaces;
  return namespaces.filter((ns) => !foreign.has(nameOfNamespace(ns)));
}
const NAMESPACE_PREFIX = seriesNamespace('');

// The account name a series namespace is keyed by.
function nameOfNamespace (ns: string): string {
  return ns.startsWith(NAMESPACE_PREFIX) ? ns.slice(NAMESPACE_PREFIX.length) : ns;
}

// Loaded on first use, like the other storages handles here.
function erasuresStore (): ReturnType<typeof import('./erasures.ts').getErasuresLocal> {
  return (require('./erasures.ts') as typeof import('./erasures.ts')).getErasuresLocal();
}

function errorText (err: unknown): string {
  const inner = (err as { innerError?: unknown } | null)?.innerError;
  const e = inner instanceof Error ? inner : err;
  return e instanceof Error ? e.message : String(e);
}

/**
 * The refusal of per-user file storage to reopen an erased account's files,
 * possibly wrapped. (PostgreSQL's refusal of rows of an unindexed id, PU001,
 * is not one: no erasure step inserts a row, so it would only hide a fault.)
 */
function isErasedUserError (err: unknown): boolean {
  for (let e = err, depth = 0; e != null && depth < 5; depth++) {
    const x = e as { name?: unknown; message?: unknown; innerError?: unknown; cause?: unknown };
    if (x.name === 'ErasedUserError' || (typeof x.message === 'string' && x.message.startsWith('user directory erased'))) return true;
    e = x.innerError ?? x.cause;
  }
  return false;
}
type ResultBag = Record<string, unknown>;
type Next = (err?: unknown) => void;
type StorageLayer = {
  accesses: { removeAll (user: { id: string }, cb: (err: Error | null) => void): void };
  profile: { removeAll (user: { id: string }, cb: (err: Error | null) => void): void };
  webhooks: {
    removeAll (user: { id: string }, cb: (err: Error | null) => void): void;
    find? (user: { id: string }, query: Record<string, unknown>, options: Record<string, unknown>, cb: (err: unknown, items?: Array<{ id: string }>) => void): void;
  };
  sessions: { remove (query: Record<string, unknown>, cb: (err: Error | null) => void): void };
};

class Deletion {
  logger: Logger;
  storageLayer: StorageLayer;
  config: Config;
  constructor (_logging: unknown, storageLayer: StorageLayer, config: Config) {
    this.logger = getLogger('business:deletion');
    this.storageLayer = storageLayer;
    this.config = config;
  }

  /**
   * Who may delete, as `user-account:delete` allows: first the admin key in
   * full scope (subject to this core's `admin.lockdown`), then a personal token,
   * for its own account only.
   */
  async checkIfAuthorized (context: MethodContext, params: Record<string, unknown>, result: ResultBag, next: Next) {
    const canDelete = this.config.get('user-account:delete') as string[];
    if (canDelete.includes('adminToken')) {
      if (isAdminKeyInFullScope(context.authorizationHeader, this.config)) {
        // This core's admin.lockdown binds the admin key here too (capability
        // `users`); an account's own token is never locked.
        const locked = lockdownRefusal(this.config, 'users');
        if (locked != null) return next(locked);
        context.deletionByAdmin = true;
        // An administration act: kept in the platform trail (audit `admin-acts`).
        context.auditIntegrityPayload = { subject: { via: 'admin-key' } };
        return setAdminAuditAccessId(context, params, result, next);
      }
      // Neither the key nor the header: a near-miss key would land in the log.
      if (!context.access?.isPersonal?.()) {
        this.logger.warn('Unauthorized attempt to delete an account', {
          username: params.username,
          ip: context.source?.ip
        });
      }
    }
    if (canDelete.includes('personalToken')) {
      if (context.access &&
                context.access.isPersonal &&
                context.access.isPersonal()) {
        // A personal token only deletes its own account, whatever the
        // transport (a batch call or socket.io names the target in params).
        const usersRepository = await getUsersRepository();
        const targetId = typeof params.username === 'string'
          ? await usersRepository.getUserIdForUsername(params.username)
          : null;
        // The holder's own deletion: kept in the platform trail only when the
        // operator names `auth.delete` there (not an administration act).
        context.auditIntegrityPayload = { subject: { via: 'personal-token', userId: context.user?.id } };
        if (targetId == null || targetId !== context.user?.id) {
          return next(errors.forbidden('A personal token can only delete its own account.'));
        }
        return next();
      }
      // Personal tokens may delete but the caller has none: 403.
      return next(errors.invalidAccessToken('Cannot find access from token.', 403));
    }
    return next(errors.unknownResource());
  }

  async validateUserExists (context: MethodContext, params: { username: string }, _result: ResultBag, next: Next) {
    const usersRepository = await getUsersRepository();
    const user = await usersRepository.getUserByUsername(params.username);
    // The account the platform-trail record names: its id and the keyed hash of its name, never the name.
    const payload = context.auditIntegrityPayload;
    if (payload != null && typeof payload === 'object' && 'subject' in payload) {
      const target = user?.id != null ? { userId: user.id, username: user.username } : { username: params.username };
      context.auditIntegrityPayload = { ...payload, target: scrubAccountNames(target, this.config) };
    }
    if (!user || !user.id) {
      return next(errors.unknownResource('user', params.username));
    }
    context.user = { id: user.id, username: user.username };
    next();
  }

  async validateUserFilepaths (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    // The user's paths (the directory deleteUserFiles removes).
    const dirPaths = [
      path.join(this.config.get('storages:engines:filesystem:previewsDirPath') as string, context.user.id)
    ];
    // NOTE Since user specific paths are created lazily, we should not expect
    //  them to be there. But _if_ they are, they need be accessible.
    // Let's check if we can change into and write into the user's paths:
    const inaccessibleDirectory = findNotAccessibleDir(dirPaths);
    if (inaccessibleDirectory) {
      const error = new Error(`Directory '${inaccessibleDirectory}' is inaccessible or missing.`);
      this.logger.error(error, error);
      return next(errors.unexpectedError(error));
    }
    next();
  }

  // Objections of the plugins (an account that would be left without any way
  // in): the owner's deletion is refused; an admin-key deletion goes through,
  // logged, so the operator can act.
  async checkDeletionGuards (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const objections: DeletionObjection[] = await runDeletionGuards({ id: context.user.id, username: context.user.username }, this.logger);
    if (objections.length === 0) return next();
    if (context.deletionByAdmin === true) {
      for (const o of objections) this.logger.warn('account deletion by the admin key despite: ' + o.message, { userId: context.user.id, ...o.data });
      return next();
    }
    const [first] = objections;
    return next(errors.invalidOperation(first.message, Object.assign({}, ...objections.map((o) => o.data))));
  }

  // Relationships that live on other accounts (delegations, consent grants):
  // the plugins owning them tear them down while this account's records still
  // name the counterparties. Best-effort, never fails the deletion.
  async runTeardownSteps (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    await runDeletionTeardownSteps({ id: context.user.id, username: context.user.username }, this.logger);
    next();
  }

  // The record of the deletion in the account's own trail, where that trail
  // outlives the account (`audit.onUserDelete: keep`): before any data goes.
  // Never fails the erasure (its proof is the ledger row); a record that
  // cannot be written is logged and counted as lost by the audit. The client
  // address and the access are kept for a deletion by the holder only.
  async recordAccountDeleted (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const trigger = this.#triggerOf(context);
      const byHolder = trigger === 'holder' && context.deletionByAdmin !== true && context.access?.isPersonal?.() === true;
      await writeAccountDeletedRecord(context.user.id, {
        trigger,
        ip: byHolder ? context.source?.ip : null,
        accessId: byHolder ? context.access?.id : null
      }, this.config);
    } catch (err: unknown) {
      this.logger.error(`the audit record of the deletion of account ${context.user.id} was not written`, err);
    }
    next();
  }

  // What decided the erasure: its record's (a resumed one recorded without
  // its trigger is `unknown`), else this run's.
  #triggerOf (context: MethodContext): string {
    const record = context.erasure;
    return record != null
      ? (record.trigger ?? 'unknown')
      : (context.erasureTrigger ?? (context.deletionByAdmin === true ? 'admin' : 'holder'));
  }

  async deleteUserFiles (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const dirPaths = [
      this.config.get('storages:engines:filesystem:previewsDirPath') as string
    ];
    for (const dirPath of dirPaths) {
      await fs.promises.rm(path.join(dirPath, context.user.id), { recursive: true, force: true });
    }
    next();
  }

  // Series are keyed by a name of the account, not by its id. Drops the
  // namespace of the canonical username (resolved by validateUserExists,
  // whatever name addressed the deletion) and of every alias, former usernames
  // included. Runs before deleteUser, while the alias index still lists them.
  async deleteHFData (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const conn = require('storages').seriesConnection;
    if (conn) {
      const usersRepository = await getUsersRepository();
      // With those an erasure taken over from another name recorded (no
      // longer listed when that name was freed since).
      const namespaces = ownNamespaces(context, [...new Set([
        ...await accountSeriesNamespaces(usersRepository.usersIndex, context.user.id, context.user.username),
        ...(context.seriesNamespaces ?? [])
      ])]);
      context.seriesNamespaces = namespaces;
      for (const namespace of namespaces) {
        await conn.dropDatabase(namespace);
      }
    }
    next();
  }

  // The high-frequency workers cache series credentials for a while and take
  // no deletion signal: a point written between deleteHFData and the removal
  // of the account recreates its namespace. Drops the same namespaces again,
  // as the last step, once the account no longer resolves. The names deleteUser
  // freed can be registered again meanwhile: the names another account holds
  // are looked up again, and their series left alone.
  async dropHFDataAgain (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const conn = require('storages').seriesConnection;
    if (conn != null && context.seriesNamespaces != null) {
      const heldNow = await this.#foreignNames(context.user.id, [context.user.username, ...context.seriesNamespaces.map(nameOfNamespace)]);
      context.foreignNames = new Set([...(context.foreignNames ?? []), ...heldNow]);
      for (const namespace of ownNamespaces(context, context.seriesNamespaces)) {
        try {
          await conn.dropDatabase(namespace);
        } catch (err: unknown) {
          // The account is already gone: report, do not fail the deletion.
          this.logger.error('Dropping the series of a deleted account again failed for ' + namespace, err);
        }
      }
    }
    next();
  }

  // The durable record of the erasure (business/src/erasureLedger), written
  // after every other step. A write that fails fails the erasure: its record
  // in progress stays, and the auto-deletion sweep completes it (this step
  // only), so no erasure looks finished without its proof. Nothing is written
  // for an erasure with no decision recorded (trigger `system`, the default of
  // eraseAccount); a delegated creation rolled back or undone has its own
  // trigger (`creation-undone`) and is recorded. The trigger is the record's:
  // a resumed erasure recorded before triggers were kept (null) is `unknown`,
  // never read as `system`.
  async writeErasureLedger (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const record = context.erasure;
    const trigger = this.#triggerOf(context);
    if (trigger === 'system' || context.erasureLost === true) {
      this.logger.info(`erasure ledger: nothing recorded for account ${context.user.id} (` +
        (trigger === 'system' ? 'an erasure with no decision recorded, trigger system' : 'the erasure is no longer this one') + ')');
      return next();
    }
    if (!erasureLedgerConfig(this.config).enabled) return next();
    try {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const { getAPIVersion } = require('middleware/src/project_version.ts');
      let serverVersion: string | null = null;
      try { serverVersion = String(await getAPIVersion()); } catch { serverVersion = null; }
      const now = Date.now();
      const managedData = await this.#managedDataOutcome(context);
      const entry = await writeErasureRecord(platform, ledgerKey(this.config), {
        userId: context.user.id,
        username: context.user.username,
        startedAt: record?.startedAt ?? now,
        deletedAt: now,
        trigger,
        coreId: platform.coreId ?? null,
        stepsCompleted: record?.doneSteps ?? [],
        auditMode: this.onUserDeleteMode() === 'keep' ? 'keep' : 'erase',
        attempts: record?.attempts ?? 1,
        serverVersion,
        ...(managedData != null ? { managedData } : {})
      });
      // One structured line per record: a log shipper keeps a second copy.
      this.logger.info('account erased', { userIdHash: entry.userIdHash, trigger, coreId: entry.coreId });
    } catch (err: unknown) {
      this.logger.error(`the erasure ledger record of account ${context.user.id} could not be written: the erasure is completed again later`, err);
      return next(errors.unexpectedError(err));
    }
    next();
  }

  // The account's managed data (the `_managed` store: streams and events the
  // platform owner controls, kept apart from the account's own data), as
  // `managedStorage.onUserDelete` says: kept under a retention record
  // (`keep`, the default: read and purged through the /system routes of this
  // core only) or purged (`erase`); an account without any leaves nothing.
  // Runs once the account's accesses are gone (deleteUser): from then on no
  // access of the account, its platform accesses included, writes there, so
  // the outcome is final (a call already past its checks may still land:
  // kept with the rest under `keep`). The record names the account by id and
  // by the erasure ledger's keyed hash of its username, never by its name;
  // its `deletedAt` is the erasure's start, the same for a resumed erasure.
  // Nothing to do on a core that does not mount the managed store.
  async retainManagedData (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const store = managedStore();
    if (store == null) return next();
    try {
      let hash: string | null = null;
      let keyId: string | null = null;
      try {
        const key = ledgerKey(this.config);
        hash = usernameHash(key, context.user.username);
        keyId = key.keyId;
      } catch (err: unknown) {
        this.logger.warn(`managed data of account ${context.user.id}: no keyed hash of its username in the retention record (${errorText(err)})`);
      }
      let coreId: string | null = null;
      try {
        coreId = (await require('platform').getPlatform()).coreId ?? null;
      } catch {
        coreId = null;
      }
      const { onUserDelete } = managedRetentionConfig(this.config);
      context.managedData = await settleManagedData(store, context.user, {
        mode: onUserDelete,
        deletedAt: (context.erasure?.startedAt ?? Date.now()) / 1000,
        coreId,
        usernameHash: hash,
        usernameHashKeyId: keyId
      });
      if (context.managedData !== 'none') this.logger.info(`managed data of account ${context.user.id}: ${context.managedData}`);
    } catch (err: unknown) {
      this.logger.error(err, err);
      return next(errors.unexpectedError(err));
    }
    next();
  }

  // The outcome for the ledger: this run's, else (a resumed erasure that
  // settled it in an earlier attempt) `retained` when a retention record is
  // there; unknown otherwise (left out). Null on a core without the store.
  async #managedDataOutcome (context: MethodContext): Promise<ManagedDataOutcome | null> {
    if (context.managedData != null) return context.managedData;
    const store = managedStore();
    if (store == null) return null;
    try {
      return (await store.getRetained(context.user.id)) != null ? 'retained' : null;
    } catch {
      return null;
    }
  }

  // Engine-agnostic attachment erasure. The user-directory wipe in
  // deleteAuditData covers the filesystem engine as a side-effect
  // (attachments live under the per-user directory) but leaves objects
  // behind on remote stores (S3). This step routes through the
  // EventFiles interface so every fileStorage engine converges on the
  // same end-state; for the filesystem engine it is an idempotent
  // subset of the directory wipe.
  async deleteAttachments (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const { getEventFiles } = require('storage/src/eventFiles/getEventFiles.ts');
      const eventFiles = await getEventFiles();
      await eventFiles.removeAllForUser(context.user.id);
      next();
    } catch (err: unknown) {
      this.logger.error(err, err);
      return next(errors.unexpectedError(err));
    }
  }

  // Files whose save completed after the purges above (deleteAttachments and
  // the one deleteUser runs once the index entry is gone): a save that started
  // while the account was indexed. The file engines check the account again
  // once a file is stored and remove it themselves; this purge, once the
  // account is no longer indexed, removes what a check that failed to run
  // (a crash, a lost connection) left.
  async deleteAttachmentsAgain (context: MethodContext, params: unknown, result: ResultBag, next: Next) {
    await this.deleteAttachments(context, params, result, next);
  }

  // Wipes the user directory. Under `audit:onUserDelete: keep` with a
  // file-backed audit storage (SQLite), the per-user audit database lives in
  // that directory: its files (with the WAL companions) stay at their path,
  // still opened by user id, as PostgreSQL keeps the audit rows keyed by user
  // id. The file is never unlinked nor replaced, so the handles other
  // processes hold on it stay valid.
  async deleteAuditData (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const userLocalDirectory = require('storage').userLocalDirectory;
      const keep: string[] = [];
      if (this.onUserDeleteMode() === 'keep') {
        const auditStorage = require('storages').auditStorage;
        if (typeof auditStorage?.existingPathForUser === 'function') {
          const auditPath: string = auditStorage.existingPathForUser(context.user.id);
          if (path.dirname(auditPath) === userLocalDirectory.getPathForUser(context.user.id)) {
            auditStorage.closeUser?.(context.user.id);
            const name = path.basename(auditPath);
            keep.push(name, name + '-wal', name + '-shm');
          }
        }
      }
      // Let go of this process's account-file handle before the file goes.
      require('storages').userAccountStorage?.closeUser?.(context.user.id);
      await userLocalDirectory.deleteUserDirectory(context.user.id, keep, { erased: true });
      // The erased mark too (the directory is never created again).
      await this.#announceErasureMarks(context);
    } catch (err: unknown) {
      this.logger.error(err, err);
      return next(errors.unexpectedError(err));
    }
    next();
  }

  onUserDeleteMode (): string {
    return (this.config.get('audit:onUserDelete') as string) || 'erase';
  }

  // Engine-agnostic audit erasure. The filesystem wipe in deleteAuditData
  // covers SQLite as a side-effect (per-user .sqlite file lives in the user
  // dir) but leaves PG audit_events rows behind. This step routes through
  // the AuditStorage interface so every engine converges on the same
  // end-state. Runs BEFORE deleteAuditData so the SQLite path closes the DB
  // file cleanly before the directory wipe.
  //
  // Behaviour gated by `audit:onUserDelete` operator setting.
  //   erase (default): wipe via auditStorage.deleteUser.
  //   keep: skip the wipe (HIPAA / MDR long-retention regimes);
  //     deleteAuditData then keeps the SQLite audit files.
  //   pseudonymise: not implemented, refused at boot by config-validation.
  //     If somehow seen here (override during runtime), fall back to
  //     'erase' and log a warning.
  async deleteAuditDataStorage (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    try {
      const mode = this.onUserDeleteMode();
      if (mode === 'keep') {
        this.logger.info(
          `audit:onUserDelete=keep — skipping audit erasure for user ${context.user.id} (operator policy)`
        );
        return next();
      }
      if (mode === 'pseudonymise') {
        this.logger.warn(
          `audit:onUserDelete=pseudonymise requested for user ${context.user.id} but pseudonymisation of the audit is not implemented — falling back to 'erase'. config-validation should have blocked this at boot.`
        );
      }
      const auditStorage = require('storages').auditStorage;
      if (auditStorage != null) {
        await auditStorage.deleteUser(context.user.id);
      }
      next();
    } catch (err: unknown) {
      this.logger.error(err, err);
      return next(errors.unexpectedError(err));
    }
  }

  // Records written between deleteAuditDataStorage and the removal of the
  // account (a call in flight) are still there where the audit storage is not
  // in the user's directory (wiped by deleteAuditData). From now on the storage
  // refuses new ones. A failure fails the step: a record left is a residue.
  async deleteAuditDataStorageAgain (context: MethodContext, params: unknown, result: ResultBag, next: Next) {
    if (typeof require('storages').auditStorage?.existingPathForUser === 'function') return next();
    await this.deleteAuditDataStorage(context, params, result, next);
  }

  /**
   * The erasure steps, in their (load-bearing) order: auth.delete and
   * system.users.erase register them after their checks, eraseAccount runs
   * them for the other paths that remove a whole account. `teardown: false` skips the relationship teardown
   * (an account that never had relationships).
   */
  erasureSteps ({ teardown = true } = {}): Array<(context: MethodContext, params: unknown, result: ResultBag, next: Next) => unknown> {
    const steps: StepName[] = [
      // Before anything is erased: the plugins read this account's records to
      // reach the accounts it has relationships with.
      ...(teardown ? ['runTeardownSteps' as const] : []),
      // After the teardown, before the first step that removes data.
      'recordAccountDeleted',
      'deleteUserFiles',
      'deleteHFData',
      'deleteAttachments',
      'deleteAuditDataStorage',
      // deleteUser opens the user's per-user SQLite files to remove its rows:
      // after the directory wipe it would create them again, empty. Wipe after it.
      'deleteUser',
      'deleteAuditDataStorageAgain',
      'deleteAuditData',
      // Once the account is no longer indexed: files saved after the purges above.
      'deleteAttachmentsAgain',
      // Once no access of the account is left (deleteUser).
      'retainManagedData',
      // Last: points written while the steps above ran, through a series
      // credential still cached by a high-frequency worker.
      'dropHFDataAgain',
      // Once everything is gone: the durable record that it was.
      'writeErasureLedger'
    ];
    // Each step runs outside the database time limits of request handling: a
    // large account's rows take longer to remove than any request may, and an
    // erasure that can never finish is an erasure failure. Only the step: its
    // `next` is called from outside the scope, so what follows in the chain
    // (later methods, the answer, the audit write) stays limited.
    return [
      this.openErasureRecord.bind(this),
      ...steps.map((name) => this.#recordedStep(name, (this[name] as StepFn).bind(this))),
      this.closeErasureRecord.bind(this)
    ].map((step) => (context: MethodContext, params: unknown, result: ResultBag, next: Next) => {
      let stepDone!: Next;
      const nextCalled = new Promise<{ err?: unknown }>((resolve) => { stepDone = (err) => resolve({ err }); });
      nextCalled.then(({ err }) => next(err))
        .catch((chainErr: unknown) => this.logger.error('account erasure: the method chain after a step failed', chainErr));
      return require('storages').runMaintenance(async () => step(context, params, result, stepDone));
    });
  }

  /**
   * Erase a whole account outside auth.delete, with the same steps. Throws on
   * the first failing step. An erasure of the account left unfinished (its
   * record is still there) is completed instead: the steps it recorded as done
   * are skipped. `trigger` names what decided the erasure (e.g. an
   * auto-deletion's `date` or `inactivity`), kept in its record.
   * `resumeOnly`: only complete an unfinished erasure; when the account has
   * no record of one (any more), nothing is erased and the result is false.
   * `confirm`: asked once a new erasure is recorded as in progress, before
   * its first step (whoever checks for an erasure in progress sees it from
   * then on); false or a throw withdraws the record, nothing is erased, and
   * the result is false (the throw is passed on).
   */
  async eraseAccount (account: { id: string; username: string }, options: { teardown?: boolean; trigger?: string; resumeOnly?: boolean; confirm?: () => Promise<boolean> } = {}): Promise<boolean> {
    const context: MethodContext = { user: { id: account.id, username: account.username } };
    context.erasureTrigger = options.trigger ?? 'system';
    context.erasureResumeOnly = options.resumeOnly === true;
    const result: ResultBag = {};
    const steps = this.erasureSteps(options);
    for (let i = 0; i < steps.length; i++) {
      await new Promise<void>((resolve, reject) => {
        steps[i](context, {}, result, (err?: unknown) => err != null ? reject(err) : resolve());
      });
      if (context.erasureNothingToResume === true) return false;
      // Step 0 opened the record. Only a new erasure is asked: one taken over
      // has already removed data, it is completed whatever happened since.
      if (i === 0 && options.confirm != null && context.erasure?.attempts === 1 && context.erasure.doneSteps.length === 0 &&
          !(await this.#confirmStart(context, options.confirm))) {
        return false;
      }
    }
    return true;
  }

  /** Asks `confirm`; on false or a throw the record goes (an erasure left recorded would be completed by the sweep). */
  async #confirmStart (context: MethodContext, confirm: () => Promise<boolean>): Promise<boolean> {
    let go = false;
    try {
      go = await confirm();
      return go;
    } finally {
      if (!go) {
        this.#stopHeartbeat(context);
        await context.erasureWrites;
        if (context.erasureLost !== true) {
          try {
            await (await erasuresStore()).delete(context.user.id);
          } catch (err) {
            this.logger.error(`account erasure: the record of the erasure of "${context.user.username}" (${context.user.id}) not started was not withdrawn: it will be completed: ${errorText(err)}`);
          }
        }
      }
    }
  }

  // The record of this erasure, in the core's storage the erasure does not
  // wipe: written before the first step, kept up to date after each one,
  // removed after the last. An unfinished record of the same account is
  // taken up again (its done steps are skipped).
  // Only one erasure of an account runs at a time: a fresh record is taken
  // with an insert that fails when one exists, an unfinished one with a
  // compare-and-set on its last update, and only once it stopped moving
  // (STALE_ERASURE_MS; a running erasure refreshes it, see #startHeartbeat).
  async openErasureRecord (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    const inProgress = () => errors.invalidOperation('An erasure of this account is already in progress.', { userId: context.user.id });
    try {
      const store = await erasuresStore();
      const { STALE_ERASURE_MS } = require('./erasures.ts') as typeof import('./erasures.ts');
      const now = Date.now();
      const existing = await store.get(context.user.id);
      let record: AccountErasureRow;
      if (context.erasureResumeOnly === true && (existing == null || existing.username !== context.user.username)) {
        // The unfinished erasure was withdrawn (its account restored) or
        // completed meanwhile, or the record is now another erasure's under
        // another name (listed again on the next pass): never start a new
        // one from here.
        context.erasureNothingToResume = true;
        return next();
      }
      if (existing != null && existing.username === context.user.username) {
        if (now - existing.updatedAt < STALE_ERASURE_MS || !(await store.claim(context.user.id, existing.updatedAt, now))) {
          // Completing only: a restore or another erasure took the record
          // over meanwhile, nothing for this one to do.
          if (context.erasureResumeOnly === true) {
            context.erasureNothingToResume = true;
            return next();
          }
          return next(inProgress());
        }
        record = { ...existing, attempts: existing.attempts + 1, updatedAt: now };
        await store.put(record);
        if (existing.seriesNamespaces != null) context.seriesNamespaces = existing.seriesNamespaces;
        context.foreignNames = await this.#foreignNames(context.user.id, [context.user.username, ...(existing.seriesNamespaces ?? []).map(nameOfNamespace)]);
        this.logger.warn(`completing the erasure of account "${context.user.username}" (${context.user.id}) started at ${new Date(existing.startedAt).toISOString()}, attempt ${record.attempts}; steps done: ${existing.doneSteps.join(', ') || 'none'}` +
          (context.foreignNames.size > 0 ? `; now held by another account, left alone: ${[...context.foreignNames].join(', ')}` : ''));
      } else {
        const trigger = context.erasureTrigger ?? (context.deletionByAdmin === true ? 'admin' : 'holder');
        record = { userId: context.user.id, username: context.user.username, trigger, startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null };
        if (existing != null) {
          // A record of the same id under another name (the account was
          // renamed during or after an erasure that did not finish): taken
          // over as the same-name one is, only once it stopped moving. Its
          // history is carried over (data may already be gone), the trigger
          // that decided it included, but every step runs again under the new
          // name: a step done under the old one (the series of a name) does
          // not cover the new one.
          if (now - existing.updatedAt < STALE_ERASURE_MS || !(await store.claim(context.user.id, existing.updatedAt, now))) {
            return next(inProgress());
          }
          // The old name's namespace with the recorded ones: points left under
          // it when it is no longer an alias of the account are dropped too.
          const carried = [...new Set([...(existing.seriesNamespaces ?? []), seriesNamespace(existing.username)])];
          record = { ...record, trigger: existing.trigger, startedAt: existing.startedAt, attempts: existing.attempts + 1, seriesNamespaces: carried };
          await store.put(record);
          context.seriesNamespaces = carried;
          // The old name may be another account's by now: its series are left alone.
          context.foreignNames = await this.#foreignNames(context.user.id, [context.user.username, ...carried.map(nameOfNamespace)]);
          this.logger.warn(`erasure of account "${context.user.username}" (${context.user.id}): taking over the unfinished erasure recorded under "${existing.username}" ` +
            `(started at ${new Date(existing.startedAt).toISOString()}, attempt ${record.attempts}); every step runs again under the new name` +
            (context.foreignNames.size > 0 ? `; now held by another account, left alone: ${[...context.foreignNames].join(', ')}` : ''));
        } else if (!(await store.insertIfAbsent(record))) {
          return next(inProgress());
        }
      }
      context.erasure = record;
      // Before any step: from the removal of the index entry (deleteUser) on,
      // the file engines refuse the account's uploads, though its directory
      // is wiped (and the erased mark set) only later, by deleteAuditData. On
      // every attempt, a resumed one in another process included.
      const userLocalDirectory = require('storage').userLocalDirectory;
      userLocalDirectory.markErasing(context.user.id);
      // Told to the core's workers before the first step, also when this
      // process is not one of them (an operator tool such as bin/erasures.js):
      // the mark is per process, the workers learn it from the broker.
      await this.#announceErasureMarks(context);
      this.#startHeartbeat(context);
    } catch (err: unknown) {
      // Nothing is erased without its record (nor its mark): an erasure that
      // fails half-way must be found again.
      this.logger.error(err, err);
      return next(errors.unexpectedError(err));
    }
    next();
  }

  /**
   * Waits until the pub/sub broker routed the erasure marks this process
   * published (bounded): logged when no broker answered, the other processes
   * of the core, if any, then hold no mark of this erasure.
   */
  async #announceErasureMarks (context: MethodContext): Promise<void> {
    const outcome = await require('storage').userLocalDirectory.announceErasureMarks();
    if (outcome === 'unreachable') {
      this.logger.warn(`erasure of account ${context.user.id}: the core's pub/sub broker did not answer, its other processes may not know ` +
        'that the account is being erased (an upload they take for it during the erasure is removed by its last purge)');
    }
  }

  /** Names among `names` that another account holds now (a resumed erasure freed them earlier). */
  async #foreignNames (userId: string, names: string[]): Promise<Set<string>> {
    const usersRepository = await getUsersRepository();
    const foreign = new Set<string>();
    for (const name of new Set(names)) {
      const holder = await usersRepository.getUserIdForUsername(name);
      if (holder != null && holder !== userId) foreign.add(name);
    }
    return foreign;
  }

  // Keeps the record's `updatedAt` fresh while the erasure runs, a long step
  // included, so no one takes it over meanwhile.
  #startHeartbeat (context: MethodContext): void {
    const { ERASURE_HEARTBEAT_MS } = require('./erasures.ts') as typeof import('./erasures.ts');
    const timer = setInterval(() => {
      // A compare-and-set, never a write: it cannot bring back a record the
      // erasure removed meanwhile, nor one withdrawn or taken over.
      this.#updateRecord(context).catch((e: unknown) => this.logger.warn('erasure record not refreshed: ' + errorText(e)));
    }, ERASURE_HEARTBEAT_MS);
    timer.unref();
    context.erasureHeartbeat = timer;
  }

  /**
   * Updates the record of the erasure running in `context` while it is still
   * this erasure's: a compare-and-set on its last update first, so a record
   * withdrawn meanwhile (its account restored) or taken over (by an erasure
   * that found this one stopped, e.g. a process frozen past the takeover
   * delay) is never written back. `change` is applied once the record is
   * held. One update at a time (steps and heartbeat), so the last update
   * known here is the stored one. False, and `erasureLost` set, when the
   * record is no longer this erasure's.
   */
  #updateRecord (context: MethodContext, change?: (record: AccountErasureRow) => void): Promise<boolean> {
    const update = async (): Promise<boolean> => {
      const record = context.erasure;
      if (record == null || context.erasureLost === true) return false;
      const store = await erasuresStore();
      const at = Math.max(Date.now(), record.updatedAt + 1);
      if (!(await store.claim(record.userId, record.updatedAt, at))) {
        context.erasureLost = true;
        return false;
      }
      record.updatedAt = at;
      if (change != null) {
        change(record);
        await store.put(record);
      }
      return true;
    };
    const done = (context.erasureWrites ?? Promise.resolve()).then(update, update);
    context.erasureWrites = done.catch(() => undefined);
    return done;
  }

  #stopHeartbeat (context: MethodContext): void {
    if (context.erasureHeartbeat != null) clearInterval(context.erasureHeartbeat);
    context.erasureHeartbeat = undefined;
  }

  async closeErasureRecord (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    this.#stopHeartbeat(context);
    try {
      await context.erasureWrites;
      // A record this erasure no longer holds is another's to remove.
      if (context.erasureLost !== true) await (await erasuresStore()).delete(context.user.id);
    } catch (err: unknown) {
      // The account is erased; a record left behind only runs the (done)
      // steps again later.
      this.logger.error('the erasure record of a fully erased account could not be removed', err);
    }
    next();
  }

  /** `step`, skipped when the record says it is done, recorded as done once it completed. */
  #recordedStep (name: StepName, step: StepFn): StepFn {
    return (context, params, result, next) => {
      const record = context.erasure;
      if (record != null && record.doneSteps.includes(name)) return next();
      let answered = false;
      const done = (err?: unknown): void => {
        if (answered) return;
        answered = true;
        const resuming = record != null && record.attempts > 1;
        // Per-user files of an account whose directory is already gone refuse
        // to open again (by design): on a resumed erasure that means done.
        // Never for the managed data: its files are not in the account's
        // directory, a failure there is a failure (no outcome, no proof).
        const erasedMeansDone = resuming && name !== 'retainManagedData' && isErasedUserError(err);
        if (err != null && !erasedMeansDone) {
          this.#stopHeartbeat(context);
          if (record == null) return next(err);
          this.#updateRecord(context, (r) => { r.lastError = `${name}: ${errorText(err)}`; })
            .catch((e: unknown) => this.logger.warn('erasure record not updated: ' + errorText(e)))
            .finally(() => next(err));
          return;
        }
        if (record == null) return next();
        this.#updateRecord(context, (r) => {
          r.doneSteps.push(name);
          if (name === 'deleteHFData' && context.seriesNamespaces != null) r.seriesNamespaces = context.seriesNamespaces;
        }).then((held) => {
          if (held) return next();
          // Withdrawn or taken over meanwhile: no further step runs here.
          this.#stopHeartbeat(context);
          this.logger.error(`the erasure of account "${context.user.username}" (${context.user.id}) stops after step ${name}: ` +
            'its record was withdrawn (the account restored) or taken over by another erasure meanwhile, or could not be refreshed');
          next(errors.invalidOperation('The erasure of this account was withdrawn or taken over meanwhile, or its record could not be refreshed: stopped.', { userId: context.user.id }));
        }, (e: unknown) => {
          // A step not recorded as done is run again on a resume, on data
          // already gone: every step accepts that.
          this.logger.warn('erasure record not updated: ' + errorText(e));
          next();
        });
      };
      // A step that rejects without answering fails like one that answers an error.
      Promise.resolve(step(context, params, result, done)).catch(done);
    };
  }

  async deleteUser (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
    let webhookIds: string[] = [];
    try {
      webhookIds = await this.#webhookIds(context.user.id);
      const dbCollections = [
        this.storageLayer.accesses,
        this.storageLayer.profile,
        this.storageLayer.webhooks
      ];
      const removals = dbCollections
        .map((coll) => fromCallback((cb: (err: Error | null) => void) => coll.removeAll(context.user, cb)));
      // Every removal is awaited whatever fails: a rejection left pending
      // would surface as an unhandled rejection, which ends the worker.
      // A name another account took since an earlier attempt freed it is not
      // this account's any more: nothing keyed by it is touched.
      const nameIsOurs = !context.foreignNames?.has(context.user.username);
      const settled = await Promise.allSettled([
        (async () => {
          const usersRepository = await getUsersRepository();
          await usersRepository.deleteOne(context.user.id, nameIsOurs ? context.user.username : null);
        })(),
        ...removals,
        // With the rest: a removal that fails (a resumed erasure meeting files
        // already gone) does not leave the sessions behind.
        ...(nameIsOurs ? [fromCallback((cb: (err: Error | null) => void) => this.storageLayer.sessions.remove({ username: context.user.username }, cb))] : []),
        fromCallback((cb: (err: Error | null) => void) => this.storageLayer.sessions.remove({ userId: context.user.id }, cb))
      ]);
      // The repository busts the account's cache entries inside deleteOne, which
      // can finish before the removals above commit: a lookup in between could
      // re-cache what they remove. Bust again now that all have settled.
      cache.unsetUserById(context.user.id);
      const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (failed != null) throw failed.reason;
    } catch (error) {
      this.logger.error(error, error);
      return next(errors.unexpectedError(error));
    }
    signalWebhooksStopped(context.user.username, webhookIds);
    result.userDeletion = { username: context.user.username };
    next();
  }

  async #webhookIds (userId: string): Promise<string[]> {
    if (typeof this.storageLayer.webhooks.find !== 'function') return [];
    try {
      return await storedWebhookIds(this.storageLayer.webhooks as Parameters<typeof storedWebhookIds>[0], userId);
    } catch (err: unknown) {
      // The service then stops them when it next restarts.
      this.logger.warn('Could not list the webhooks of the account being deleted', err);
      return [];
    }
  }
}

function findNotAccessibleDir (paths: string[]): string {
  let notAccessibleDir = '';
  for (const path of paths) {
    let stat;
    try {
      stat = fs.statSync(path);
      if (!stat.isDirectory()) {
        throw new Error();
      }
      fs.accessSync(path, fs.constants.W_OK + fs.constants.X_OK);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // ignore if file does not exist
        continue;
      } else {
        notAccessibleDir = path;
        break;
      }
    }
  }
  return notAccessibleDir;
}
export default Deletion;
export { Deletion };
