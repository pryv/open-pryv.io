/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * AuditStorage interface: contract for the audit storage manager, which
 * hands out per-user audit databases (kept in an LRU cache by the engines).
 *
 * The type definitions sit next to the runtime contract (`REQUIRED_METHODS`,
 * `validateAuditStorage`); consumers load this module with `require(...)`.
 */

import type { UserAuditDatabase } from './UserAuditDatabase.js';

/**
 * The reserved id the trail of this core's administration acts is kept
 * under: the records of audited calls that have no account of this core in
 * their context. It is not an account and can never be one (account ids are
 * cuids, without a dash). A storage that keeps it (`acceptsPlatformTrail`)
 * exempts this exact id, and no other, from the refusal of records of
 * accounts that are not in the users index, and never deletes it as an
 * account (`deleteUser` refuses it).
 */
const PLATFORM_TRAIL_USER_ID = 'platform-trail';

/** Whether `userId` is the reserved id of the platform trail (exact match). */
function isPlatformTrail (userId: unknown): boolean {
  return userId === PLATFORM_TRAIL_USER_ID;
}

/** The refusal of `deleteUser(PLATFORM_TRAIL_USER_ID)`. */
function platformTrailDeletionError (): Error {
  return Object.assign(new Error('"' + PLATFORM_TRAIL_USER_ID + '" is the trail of the administration acts of this core, not an account: not deleted'),
    { code: 'PLATFORM_TRAIL_NOT_AN_ACCOUNT' });
}

/**
 * The refusal of `importAllEvents` on the platform trail: an imported record
 * carries an old time with a new position in the audit chain, which the
 * prune of that trail must never meet.
 */
function platformTrailImportError (): Error {
  return Object.assign(new Error('"' + PLATFORM_TRAIL_USER_ID + '" is the trail of the administration acts of this core: records are never imported into it'),
    { code: 'PLATFORM_TRAIL_NO_IMPORT' });
}

export interface AuditStorage {
  init(): Promise<AuditStorage>;
  getVersion(): string;
  checkInitialized(): void;
  forUser(userId: string): Promise<UserAuditDatabase>;
  deleteUser(userId: string): Promise<void>;
  /**
   * Optional: refuse records of accounts that are erased, where the storage
   * does not do it by nature. Returns whether it does from now on.
   */
  refuseUnindexedUsers?(on: boolean): boolean;
  /**
   * Optional: whether the storage keeps the platform trail under
   * `PLATFORM_TRAIL_USER_ID` (see there). Without it, records with no account
   * go to syslog only.
   */
  acceptsPlatformTrail?(): boolean;
  /**
   * Optional, tests only: remove every record, the platform trail's
   * included, where the storage does not keep them in the users' directories
   * (which the end of a test run removes).
   */
  deleteAllTestOnly?(): Promise<void>;
  /**
   * Optional: chain (`true`) or not (`false`, the initial state) the records
   * written from now on (see `auditChain.ts`): handed by the audit component
   * from `audit.chain.active`. Returns whether they are chained. A storage
   * that has it also gives its per-user databases the chain's read surface
   * ({@link AUDIT_CHAIN_READ_METHODS}), and lists its trails.
   */
  useAuditChain?(on: boolean): boolean;
  /** Optional, with `useAuditChain`: the ids of the trails kept here, the platform trail's included. */
  auditChainTrails?(): Promise<string[]>;
  /**
   * Optional: the trails holding a record with `time < beforeTime` (due for
   * a retention), without opening them through `forUser`: their ids sorted
   * (the store's own order: byte order on files, the database's order of
   * text on a database), those after `afterUserId` (null: from the first), at most
   * `limit` of them (`due`), and `next`, the cursor of the next page (the
   * last id returned when the page is full, else null). The platform trail
   * is listed like any trail (the caller filters it). An engine whose
   * trails are files never opens one whose owner is not the OS user of this
   * process (a read-only open leaves files of its own next to it): such a
   * trail is returned in `notOpened`, with the owner's uid, and is not in
   * `due`; it is in neither when its file is absent. A trail whose file
   * could not be examined (`stat` failed other than by its absence, or the
   * file could not be opened or read) is returned in `failed`, never
   * skipped in silence.
   */
  auditTrailsDueBefore?(beforeTime: number, afterUserId: string | null, limit: number): Promise<DueTrails>;
  close(): void;
}

/** A page of `auditTrailsDueBefore`. */
export type DueTrails = {
  due: string[];
  /** Trails not opened: their file belongs to another OS user (`uid`). Always empty where the trails are not files. */
  notOpened: Array<{ userId: string, uid: number }>;
  /** Trails whose file could not be examined (not `stat`ed, opened or read). Always empty where the trails are not files. */
  failed: string[];
  next: string | null;
};

/**
 * The audit chain's surface on a per-user database (all or none, feature
 * detected): the head of the trail, the chain rows in seq order joined with
 * their records, the records outside the chain, the stored checkpoints; the
 * storing of a checkpoint and the cut of a prune.
 */
const AUDIT_CHAIN_READ_METHODS: readonly string[] = Object.freeze(['auditChainHead', 'auditChainRows', 'auditUnchainedRows', 'auditCheckpoints',
  'writeCheckpoint', 'chainCutThrough']);

/*
 * The offline verifier does not go through an `AuditStorage` (its `init`
 * writes): an engine module may export `openAuditReadOnly(options)`, which
 * opens its audit records read-only without initialising anything and
 * returns an `AuditReadOnlyStore` (see `auditChainVerify.ts`).
 */

/** Whether a per-user audit database has the whole read surface of the audit chain. */
function hasAuditChainReads (userDb: unknown): boolean {
  return userDb != null && AUDIT_CHAIN_READ_METHODS.every((m) => typeof (userDb as Record<string, unknown>)[m] === 'function');
}

const REQUIRED_METHODS: string[] = [
  'init',
  'getVersion',
  'checkInitialized',
  'forUser',
  'deleteUser',
  'close'
];

function validateAuditStorage (instance: unknown): AuditStorage {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`AuditStorage implementation missing method: ${method}`);
    }
  }
  return obj as unknown as AuditStorage;
}

export {
  REQUIRED_METHODS,
  validateAuditStorage,
  PLATFORM_TRAIL_USER_ID,
  isPlatformTrail,
  platformTrailDeletionError,
  platformTrailImportError,
  AUDIT_CHAIN_READ_METHODS,
  hasAuditChainReads
};
