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
 * A pool of its own (never `DatabasePG`, whose first connection runs the
 * schema DDL), whose sessions are read-only by default
 * (`default_transaction_read_only`); each trail is read inside
 * `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` (one snapshot), in
 * pages, with `SELECT` statements only: a role holding `SELECT` on the audit
 * tables suffices. The chain's tables are looked for first (`to_regclass`):
 * without them, every trail is read as not chained.
 *
 * No statement timeout is set here: the role's (or the server's) applies,
 * each paged statement being short. A trail's snapshot is held for the whole
 * of its verification (one read-only transaction per trail).
 */

import pg from 'pg';
import type { AuditReadOnlyStore, AuditTrailReader, AuditRecordLike, TrailRowStats } from '../../../interfaces/auditStorage/auditChainVerify.ts';
import { AuditStoreUnreadableError } from '../../../interfaces/auditStorage/auditChainVerify.ts';
import type { DatabasePG } from './DatabasePG.ts';
import { UserAuditDatabasePG, fromDB } from './UserAuditDatabasePG.ts';

const { Pool } = pg;

type LoggerLike = { debug: (...a: unknown[]) => void, info: (...a: unknown[]) => void, warn: (...a: unknown[]) => void, error: (...a: unknown[]) => void };
type ReadOnlyOptions = {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  getLogger?: (name: string) => LoggerLike;
};
type QueryResultLike = { rows: Array<Record<string, unknown>> };
type ClientLike = { query: (sql: string, values?: unknown[]) => Promise<QueryResultLike>, release: (err?: Error) => void };
type PoolLike = { connect: () => Promise<ClientLike>, query: (sql: string, values?: unknown[]) => Promise<QueryResultLike>, end: () => Promise<void>, on: (ev: string, fn: (err: Error) => void) => void };
type Tables = { events: boolean, chain: boolean, head: boolean, checkpoints: boolean };

const NOOP = (): void => {};
const SILENT = { debug: NOOP, info: NOOP, warn: NOOP, error: NOOP };

function openAuditReadOnly (options: ReadOnlyOptions): AuditReadOnlyStore {
  const getLogger = options.getLogger ?? (() => SILENT);
  const pool = new Pool({
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password || undefined,
    max: 1,
    idleTimeoutMillis: 1000,
    connectionTimeoutMillis: 30000,
    // Every transaction of these sessions is read-only, the explicit ones too.
    options: '-c default_transaction_read_only=on'
  }) as unknown as PoolLike;
  pool.on('error', (err: Error) => getLogger('audit-chain-read-only').warn('PostgreSQL connection error: ' + err.message));

  let tablesPromise: Promise<Tables> | null = null;
  function tables (): Promise<Tables> {
    if (tablesPromise == null) {
      tablesPromise = (async () => {
        let row: Record<string, unknown>;
        try {
          row = (await pool.query("SELECT to_regclass('audit_events') IS NOT NULL AS events, to_regclass('audit_chain') IS NOT NULL AS chain, " +
            "to_regclass('audit_chain_head') IS NOT NULL AS head, to_regclass('audit_checkpoints') IS NOT NULL AS checkpoints")).rows[0];
        } catch (err) {
          throw new AuditStoreUnreadableError(`cannot read the PostgreSQL database ${options.database} at ${options.host}:${options.port}: ` +
            ((err as Error)?.message ?? String(err)), 'check the connection settings and that the role may read the audit tables');
        }
        if (row.events !== true) throw new AuditStoreUnreadableError(`the PostgreSQL database ${options.database} holds no audit records table`);
        return { events: true, chain: row.chain === true, head: row.head === true, checkpoints: row.checkpoints === true };
      })();
    }
    return tablesPromise;
  }

  async function trails (): Promise<string[]> {
    const t = await tables();
    // A trail whose records and head are gone but whose chain rows remain is listed too.
    const sql = 'SELECT user_id FROM audit_events GROUP BY user_id' + (t.head ? ' UNION SELECT user_id FROM audit_chain_head' : '') +
      (t.chain ? ' UNION SELECT user_id FROM audit_chain GROUP BY user_id' : '') + ' ORDER BY 1';
    return (await pool.query(sql)).rows.map((r) => String(r.user_id));
  }

  async function readTrail<T> (userId: string, fn: (reader: AuditTrailReader) => Promise<T>): Promise<T> {
    const t = await tables();
    const client = await pool.connect();
    let failed: Error | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tx = { query: (sql: string, values?: unknown[]) => client.query(sql, values) };
      const udb = new UserAuditDatabasePG(tx as unknown as DatabasePG, userId, { getLogger }, tx as unknown as DatabasePG);
      const reader: AuditTrailReader = {
        sidecarTables: t.chain ? 'present' : 'absent',
        head: async () => t.head ? await udb.auditChainHead() : null,
        chainRows: async (afterSeq, limit) => t.chain ? await udb.auditChainRows(afterSeq, limit) : [],
        checkpoints: async () => t.checkpoints ? await udb.auditCheckpoints() : [],
        unchainedRows: async (afterId, limit): Promise<AuditRecordLike[]> => (t.chain
          ? await udb.auditUnchainedRows(afterId, limit)
          : (await client.query('SELECT * FROM audit_events WHERE user_id = $1 AND eventid > $2 ORDER BY eventid ASC LIMIT $3',
              [userId, afterId ?? '', limit])).rows.map((r) => fromDB(r))) as AuditRecordLike[],
        rowStats: async (): Promise<TrailRowStats> => {
          const r = (await client.query('SELECT count(*)::bigint AS n, min(time) AS a, max(time) AS b FROM audit_events WHERE user_id = $1', [userId])).rows[0];
          return { count: Number(r.n ?? 0), minTime: r.a == null ? null : Number(r.a), maxTime: r.b == null ? null : Number(r.b) };
        }
      };
      return await fn(reader);
    } finally {
      try {
        await client.query('ROLLBACK');
      } catch (err) {
        failed = err as Error; // the connection is not reused
      }
      client.release(failed);
    }
  }

  return {
    engine: 'postgresql',
    trails,
    readTrail,
    close: async () => { await pool.end(); }
  };
}

export { openAuditReadOnly };
