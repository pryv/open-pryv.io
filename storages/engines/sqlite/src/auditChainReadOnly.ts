/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The audit store of this engine opened READ-ONLY, for the offline verifier
 * of the audit chain (see `interfaces/auditStorage/auditChainVerify.ts`).
 *
 * Each trail's file is opened with `readonly` and `fileMustExist`, and never
 * initialised: no journal-mode pragma, no table created, no migration, no
 * marker file, no directory created, and the handle is not the server's.
 * The base directory is walked as the users' local directory lays it out
 * (`<base>/<last char>/<2nd last>/<3rd last>/<userId>/`), without creating
 * it. One read transaction per trail: a server writing meanwhile cannot make
 * the head and the rows disagree.
 *
 * SQLite may leave empty `-wal` / `-shm` companions next to a file in WAL
 * mode when the directory is writable; the database file itself is never
 * written. A file it cannot open read-only is `store-unreadable`: never a
 * fallback to a writing open. Seen with SQLite as bundled: in a read-only
 * directory, a file closed cleanly (no `-wal` / `-shm` beside it) cannot be
 * read (the remedy: verify a copy in a writable scratch directory); the same
 * file copied with its `-wal` and `-shm` (taken while a server had it open)
 * is read.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import type { AuditChainHead, AuditChainRow, AuditCheckpoint } from '../../../interfaces/auditStorage/auditChain.ts';
import type { AuditReadOnlyStore, AuditTrailReader, AuditRecordLike, TrailRowStats } from '../../../interfaces/auditStorage/auditChainVerify.ts';
import { AuditStoreUnreadableError } from '../../../interfaces/auditStorage/auditChainVerify.ts';
import { AuditUserDatabase } from './userSQLite/UserDatabase.ts';
import { databaseFileName } from './userSQLite/Storage.ts';
import { fromDB } from './userSQLite/schema/events.ts';

type LoggerLike = { debug: (...a: unknown[]) => void, info: (...a: unknown[]) => void, warn: (...a: unknown[]) => void, error: (...a: unknown[]) => void };
type LoggerFactory = { getLogger: (name: string) => LoggerLike };
type ReadOnlyOptions = {
  /** `storages:engines:sqlite:path`: the base of the users' local directories. */
  path: string;
  /** The storage's id, the stem of its file name (`audit`). */
  storageId?: string;
  getLogger?: (name: string) => LoggerLike;
};
type StmtLike = { get: (...p: unknown[]) => Record<string, unknown> | undefined, all: (...p: unknown[]) => Array<Record<string, unknown>>, run: (...p: unknown[]) => unknown };
type ReadOnlyHandle = {
  db: { prepare: (sql: string) => StmtLike, close: () => void, inTransaction: boolean };
  auditChainHead: () => Promise<AuditChainHead | null>;
  auditChainRows: (afterSeq: number | null, limit: number) => Promise<AuditChainRow[]>;
  auditUnchainedRows: (afterId: string | null, limit: number) => Promise<AuditRecordLike[]>;
  auditCheckpoints: () => Promise<AuditCheckpoint[]>;
};

const NOOP = (): void => {};
const SILENT: LoggerFactory = { getLogger: () => ({ debug: NOOP, info: NOOP, warn: NOOP, error: NOOP }) };
const REMEDY = 'copy the audit file (with its -wal and -shm files, if any) into a writable scratch directory and verify the copy';

function shardPath (base: string, userId: string): string {
  if (typeof userId !== 'string' || userId.length < 3 || /[/\\\0]/.test(userId) || userId === '.' || userId === '..') {
    throw new Error('not a trail id: ' + JSON.stringify(userId));
  }
  const n = userId.length;
  return path.join(base, userId[n - 1], userId[n - 2], userId[n - 3], userId);
}

async function subdirectories (dir: string, shard: boolean): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e: { isDirectory: () => boolean, name: string }) => e.isDirectory() && (!shard || e.name.length === 1))
      .map((e: { name: string }) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function exists (file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function openAuditReadOnly (options: ReadOnlyOptions): AuditReadOnlyStore {
  const base = options.path;
  if (typeof base !== 'string' || base === '' || base === 'REPLACE ME') {
    throw new AuditStoreUnreadableError('storages:engines:sqlite:path is not configured');
  }
  // A wrong path is not an empty store.
  if (!existsSync(base) || !statSync(base).isDirectory()) {
    throw new AuditStoreUnreadableError(`the users' directory ${base} (storages:engines:sqlite:path) does not exist`, 'check the configuration given with --config');
  }
  const fileName = databaseFileName(options.storageId ?? 'audit');
  const loggers: LoggerFactory = options.getLogger != null ? { getLogger: options.getLogger } : SILENT;

  async function trails (): Promise<string[]> {
    const out: string[] = [];
    for (const d1 of await subdirectories(base, true)) {
      for (const d2 of await subdirectories(path.join(base, d1), true)) {
        for (const d3 of await subdirectories(path.join(base, d1, d2), true)) {
          for (const userId of await subdirectories(path.join(base, d1, d2, d3), false)) {
            if (userId.length < 3 || !userId.endsWith(d3 + d2 + d1) || userId.startsWith('user.')) continue;
            if (await exists(path.join(base, d1, d2, d3, userId, fileName))) out.push(userId);
          }
        }
      }
    }
    return out.sort();
  }

  async function readTrail<T> (userId: string, fn: (reader: AuditTrailReader) => Promise<T>): Promise<T> {
    const dbPath = path.join(shardPath(base, userId), fileName);
    let handle: ReadOnlyHandle;
    let tables: Set<string>;
    try {
      // A function constructor (see UserDatabase.ts): typed here by what this module uses of it.
      const ReadOnlyAuditDatabase = AuditUserDatabase as unknown as new (l: LoggerFactory, p: { dbPath: string, userId: string, readOnly: true }) => ReadOnlyHandle;
      handle = new ReadOnlyAuditDatabase(loggers, { dbPath, userId, readOnly: true });
    } catch (err) {
      throw new AuditStoreUnreadableError(`cannot open ${dbPath} read-only: ${(err as Error)?.message ?? String(err)}`, REMEDY);
    }
    try {
      try {
        handle.db.prepare('BEGIN').run();
        tables = new Set(handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints')")
          .all().map((r) => String(r.name)));
      } catch (err) {
        throw new AuditStoreUnreadableError(`cannot read ${dbPath} read-only: ${(err as Error)?.message ?? String(err)}`, REMEDY);
      }
      if (!tables.has('events')) throw new AuditStoreUnreadableError(`${dbPath} holds no audit records table`);
      const chained = tables.has('audit_chain');
      const reader: AuditTrailReader = {
        sidecarTables: chained ? 'present' : 'absent',
        head: async () => tables.has('audit_chain_head') ? await handle.auditChainHead() : null,
        chainRows: async (afterSeq, limit) => chained ? await handle.auditChainRows(afterSeq, limit) : [],
        checkpoints: async () => tables.has('audit_checkpoints') ? await handle.auditCheckpoints() : [],
        unchainedRows: async (afterId, limit) => chained
          ? await handle.auditUnchainedRows(afterId, limit)
          : handle.db.prepare('SELECT * FROM events WHERE eventid > ? ORDER BY eventid ASC LIMIT ?').all(afterId ?? '', limit).map((r) => fromDB(r)),
        rowStats: async (): Promise<TrailRowStats> => {
          const r = handle.db.prepare('SELECT count(*) AS n, min(time) AS a, max(time) AS b FROM events').get() ?? {};
          return { count: Number(r.n ?? 0), minTime: r.a == null ? null : Number(r.a), maxTime: r.b == null ? null : Number(r.b) };
        }
      };
      return await fn(reader);
    } finally {
      try { if (handle.db.inTransaction) handle.db.prepare('ROLLBACK').run(); } catch { /* closing anyway */ }
      handle.db.close();
    }
  }

  return {
    engine: 'sqlite',
    trails,
    readTrail,
    close: async () => {}
  };
}

/** The audit file of a trail under the users' base directory (nothing opened, nothing created). */
function auditTrailFile (base: string, userId: string, storageId: string = 'audit'): string {
  return path.join(shardPath(base, userId), databaseFileName(storageId));
}

export { openAuditReadOnly, auditTrailFile };
