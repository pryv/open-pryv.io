/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { Readable } from 'stream';
import type { RetentionRecord } from '../managedStorage/ManagedStorage.ts';
import type { AuditChainSummary } from '../auditStorage/auditChain.ts';

/** Per-user manifest returned by `UserBackupWriter.close()`. */
export type UserManifest = {
  userId: string;
  username: string;
  /** ms epoch (Date.now() at close time). */
  backupTimestamp: number;
  /** Item counts per collection (streams, accesses, events, ...). */
  stats: Record<string, number>;
  /** Chunk-file inventory per collection. */
  chunks: Record<string, string[]>;
  /**
   * The account's routable aliases (minted access aliases and former
   * usernames), re-reserved on restore. Added by the orchestrator to the
   * run's manifest (not set by `close()`, not in `user-manifest.json`);
   * absent in backups written before aliases were backed up.
   */
  aliases?: string[];
  /**
   * The account's audit chain as the run found it (head, last checkpoint),
   * added by the orchestrator like `aliases`; absent when the trail has no
   * chain, and in backups written before it was recorded. A reader ignores it
   * or checks it (`auditChainSummaryOf`): it is input.
   */
  auditChain?: AuditChainSummary;
};

/**
 * Per-user writer returned by `BackupWriter.openUser()`.
 * Handles writing all data scoped to a single user.
 */
export interface UserBackupWriter {
  writeStreams (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeAccesses (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeProfile (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeWebhooks (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /** Auto-chunks by maxChunkSize. */
  writeEvents (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /** Auto-chunks by maxChunkSize. */
  writeAudit (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /** Write HF series data: the series engine's exported measurements (one JSONL file). */
  writeSeries (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  writeAttachment (eventId: string, fileId: string, readStream: Readable): Promise<void>;
  /**
   * Account data as returned by `UserAccountStorage._exportAll()`: store
   * key-values as values, marked by `storeKeyValuesFormat` (the same form
   * on every engine, so a backup restores on the other engine).
   */
  writeAccountData (data: unknown): Promise<void>;
  /**
   * The account's external ids, `{ namespace, blindedValue, claimedAt }` each
   * (a whole collection: every run writes all of them). A blinded value is a
   * claim credential.
   */
  writeExternalIds (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /**
   * The account's SSO bindings, `{ field, value }` each: the platform's
   * unique `sso-<provider>` rows the account owns, the value in the storage
   * form of the platform (a whole collection: every run writes all of them).
   * Written by single-account backups, which carry no platform rows.
   */
  writeSsoBindings (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /**
   * Optional (feature-detected, absent from writers written before it): the
   * account's streams in the managed store (`:_managed:`), flat rows as the
   * managed storage exports them. Written only for an account holding managed
   * data.
   */
  writeManagedStreams? (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /** Optional, with `writeManagedStreams`: the account's events in the managed store. Auto-chunks. */
  writeManagedEvents? (items: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /** Returns the user manifest (userId, username, chunk inventory, stats). */
  close (): Promise<UserManifest>;
}

/**
 * The retention record of the managed data of an erased account, as the
 * managed storage keeps it (`userId`, `deletedAt` in seconds, the rest kept as
 * given: keyed username hash, core id).
 */
export type ManagedRetainedRecord = RetentionRecord;

export interface BackupWriteManifestParams {
  coreVersion: string;
  config: Record<string, unknown>;
  userManifests: UserManifest[];
  backupType: string;
  /** Consistency cutoff: items modified after this are excluded. */
  snapshotBefore?: number;
  backupTimestamp: number;
  /**
   * `all`: the run covers the whole core (an account it does not list did not
   * exist when it ran); `users`: the run covers the accounts named. Recorded
   * in the manifest and in the run's `chain.json` entry; absent: unknown.
   */
  scope?: 'all' | 'users';
}

/** Top-level manifest as persisted by writeManifest (the archive's
 *  completion marker) and read back via BackupReader.readManifest. */
export type BackupManifest = {
  formatVersion: number;
  coreVersion?: string;
  config?: Record<string, unknown>;
  backupType: string;
  backupTimestamp?: number;
  snapshotBefore?: number | null;
  users: UserManifest[];
  compressed?: boolean;
  [k: string]: unknown;
};

/**
 * Top-level writer for a portable, engine-agnostic backup archive.
 * Data is written as JSONL (one JSON object per line), optionally
 * gzip-compressed. Large collections (events, audit, managed events) are
 * chunked by maxChunkSize.
 */
export interface BackupWriter {
  openUser (userId: string, username: string): Promise<UserBackupWriter>;
  writePlatformData (data: AsyncIterable<unknown> | unknown[]): Promise<void>;
  /**
   * Optional (feature-detected): the managed data the core retains for an
   * erased account (no account, no users index entry), streams and events
   * as the managed storage exports them. Returns the counts written.
   */
  writeManagedRetainedData? (userId: string, streams: AsyncIterable<unknown> | unknown[], events: AsyncIterable<unknown> | unknown[]): Promise<{ streams: number, events: number }>;
  /**
   * Optional, with `writeManagedRetainedData`: every retention record of the
   * core (a whole collection: the restore takes the newest run that has it).
   * The data of a record is in this run, or in an earlier run of the chain.
   */
  writeManagedRetainedRecords? (records: AsyncIterable<ManagedRetainedRecord> | ManagedRetainedRecord[]): Promise<void>;
  /** Must be called last: the manifest is the run's completion marker. */
  writeManifest (params: BackupWriteManifestParams): Promise<void>;
  close (): Promise<void>;
}

/**
 * BackupWriter prototype object.
 * All backup writer implementations inherit from this via {@link createBackupWriter}.
 * The optional methods are not on the prototypes (here and below): the
 * validators require only these, the orchestrator feature-detects the others.
 */
const BackupWriter: BackupWriter = {
  async openUser (userId: string, username: string): Promise<UserBackupWriter> { throw new Error('Not implemented'); },

  async writePlatformData (data: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },

  async writeManifest (params: BackupWriteManifestParams): Promise<void> { throw new Error('Not implemented'); },

  async close (): Promise<void> { throw new Error('Not implemented'); }
};

// Limit tampering on existing properties
for (const propName of Object.getOwnPropertyNames(BackupWriter)) {
  Object.defineProperty(BackupWriter, propName, { configurable: false });
}

function createBackupWriter (implementation: Partial<BackupWriter>): BackupWriter {
  return Object.assign(Object.create(BackupWriter), implementation);
}

const REQUIRED_METHODS: string[] = Object.getOwnPropertyNames(BackupWriter);

function validateBackupWriter (instance: unknown): BackupWriter {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`BackupWriter implementation missing method: ${method}`);
    }
  }
  return obj as unknown as BackupWriter;
}

// ---------------------------------------------------------------------------
// UserBackupWriter prototype, returned by BackupWriter.openUser()
// ---------------------------------------------------------------------------

const UserBackupWriter: UserBackupWriter = {
  async writeStreams (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeAccesses (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeProfile (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeWebhooks (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeEvents (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeAudit (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeSeries (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeAttachment (eventId: string, fileId: string, readStream: Readable): Promise<void> { throw new Error('Not implemented'); },
  async writeAccountData (data: unknown): Promise<void> { throw new Error('Not implemented'); },
  async writeExternalIds (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async writeSsoBindings (items: AsyncIterable<unknown> | unknown[]): Promise<void> { throw new Error('Not implemented'); },
  async close (): Promise<UserManifest> { throw new Error('Not implemented'); }
};

for (const propName of Object.getOwnPropertyNames(UserBackupWriter)) {
  Object.defineProperty(UserBackupWriter, propName, { configurable: false });
}

function createUserBackupWriter (implementation: Partial<UserBackupWriter>): UserBackupWriter {
  return Object.assign(Object.create(UserBackupWriter), implementation);
}

const USER_REQUIRED_METHODS: string[] = Object.getOwnPropertyNames(UserBackupWriter);

function validateUserBackupWriter (instance: unknown): UserBackupWriter {
  const obj = instance as Record<string, unknown>;
  for (const method of USER_REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`UserBackupWriter implementation missing method: ${method}`);
    }
  }
  return obj as unknown as UserBackupWriter;
}

export {
  BackupWriter,
  createBackupWriter,
  validateBackupWriter,
  UserBackupWriter,
  createUserBackupWriter,
  validateUserBackupWriter
};
