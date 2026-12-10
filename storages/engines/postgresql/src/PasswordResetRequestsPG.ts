/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { PasswordResetDoc as ResetDoc, PasswordResetImportDoc as ImportDoc } from '../../../interfaces/baseStorage/PasswordResetRequests.ts';
import { resolveMaxAge } from '../../../interfaces/_shared/maxAge.ts';
import type { MaxAgeOption } from '../../../interfaces/_shared/maxAge.ts';
const require = createRequire(import.meta.url);

// A bearer secret: from node:crypto, not an id library.
const { secureToken } = require('../../../interfaces/_shared/secureToken.ts');
const { hashResetToken, importedExpiry } = require('../../../interfaces/baseStorage/PasswordResetRequests.ts');

const DEFAULT_MAX_AGE = 60 * 60 * 1000; // 1 hour

// First key of the two-key transaction advisory lock `generate` takes per
// username ('prst' in hex). The two-key form lives in its own key space: it
// cannot collide with the single bigint keys of the schema and migration locks.
const RESET_LOCK_CLASS = 0x70727374;

type PgDb = {
  query (sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};
type ResetRow = { id: string; username: string; expires: Date };
type Cb<T = unknown> = (err: Error | null, result?: T) => void;

/**
 * PostgreSQL implementation of PasswordResetRequests storage.
 * Rows are keyed by the sha256 of the token; the token itself is not stored.
 */
class PasswordResetRequestsPG {
  db: PgDb;
  /** The lifetime: a number, or a function read at each use (see `MaxAgeOption`). */
  options: { maxAge: MaxAgeOption };

  constructor (db: PgDb, options?: { maxAge?: MaxAgeOption }) {
    this.db = db;
    this.options = { maxAge: (options && options.maxAge) || DEFAULT_MAX_AGE };
  }

  /**
   * Get the live password reset request matching a token and username.
   */
  get (token: string, username: string, callback: Cb<ResetDoc | null>): void {
    this.db.query(
      'SELECT id, username, expires FROM password_resets WHERE id = $1 AND username = $2 AND expires > $3',
      [hashResetToken(token), username, new Date()]
    )
      .then((res) => {
        const rows = res.rows as ResetRow[];
        if (rows.length === 0) return callback(null, null);
        callback(null, toDoc(rows[0]));
      })
      .catch(callback);
  }

  /**
   * Create a new password reset request, replacing any previous one of the
   * same username and removing expired ones. Returns the token.
   *
   * One live request per username, also under concurrent calls: the delete
   * and the insert run in one transaction holding a per-username advisory
   * lock, so a second call waits for the first to commit and its delete then
   * sees (and removes) the first call's row. Without the lock, two calls
   * under READ COMMITTED each delete with a snapshot that misses the other's
   * insert, and both requests stay live.
   */
  generate (username: string, callback: Cb<string>): void {
    const token = secureToken();
    const now = new Date();
    const expires = this.getNewExpirationDate();
    // Only this username's rows under its lock: two generations for different
    // usernames lock disjoint rows, so they never wait on each other (the
    // expired rows of other usernames, which both used to delete in one
    // statement, could be locked in opposite orders: a deadlock).
    const replace = async (db: PgDb): Promise<void> => {
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [RESET_LOCK_CLASS, username]);
      await db.query('DELETE FROM password_resets WHERE username = $1', [username]);
      await db.query(
        'INSERT INTO password_resets (id, username, expires) VALUES ($1, $2, $3)',
        [hashResetToken(token), username, expires]
      );
    };
    const withTx = (this.db as PgDb & { withTransaction?: <T>(fn: (client: PgDb) => Promise<T>) => Promise<T> }).withTransaction;
    if (withTx == null) return callback(new Error('PasswordResetRequestsPG.generate: the connection offers no transactions'));
    withTx.call(this.db, replace)
      .then(async () => {
        // The expired requests of every account, after the commit and outside
        // any lock: rows another transaction holds are skipped (a later call
        // removes them), so this never waits.
        try {
          await this.db.query('DELETE FROM password_resets WHERE id IN ' +
            '(SELECT id FROM password_resets WHERE expires <= $1 FOR UPDATE SKIP LOCKED)', [now]);
        } catch {
          // A failed cleanup leaves expired rows, which `consume` never accepts.
        }
        callback(null, token);
      })
      .catch(callback);
  }

  /**
   * Delete and return the live request matching a token and username.
   */
  consume (token: string, username: string, callback: Cb<ResetDoc | null>): void {
    this.db.query(
      'DELETE FROM password_resets WHERE id = $1 AND username = $2 AND expires > $3 RETURNING id, username, expires',
      [hashResetToken(token), username, new Date()]
    )
      .then((res) => {
        const rows = res.rows as ResetRow[];
        callback(null, rows.length === 0 ? null : toDoc(rows[0]));
      })
      .catch(callback);
  }

  /**
   * Delete a password reset request.
   */
  destroy (token: string, username: string, callback: Cb<unknown>): void {
    this.db.query(
      'DELETE FROM password_resets WHERE id = $1 AND username = $2',
      [hashResetToken(token), username]
    )
      .then((res: unknown) => callback(null, res))
      .catch(callback);
  }

  /**
   * Delete every password reset request of a username.
   */
  destroyAllForUser (username: string, callback: Cb<unknown>): void {
    this.db.query('DELETE FROM password_resets WHERE username = $1', [username])
      .then((res: unknown) => callback(null, res))
      .catch(callback);
  }

  /**
   * Delete all password reset requests.
   */
  clearAll (callback: Cb<unknown>): void {
    this.db.query('DELETE FROM password_resets')
      .then((res: unknown) => callback(null, res))
      .catch(callback);
  }

  getNewExpirationDate (): Date {
    return new Date(Date.now() + resolveMaxAge(this.options.maxAge, DEFAULT_MAX_AGE));
  }

  // -- Migration methods --

  exportAll (callback: Cb<ResetDoc[]>): void {
    this.db.query('SELECT id, username, expires FROM password_resets')
      .then((res) => {
        const rows = res.rows as ResetRow[];
        callback(null, rows.map(toDoc));
      })
      .catch(callback);
  }

  importAll (data: ImportDoc[], callback: (err: Error | null) => void): void {
    if (!data || data.length === 0) return callback(null);
    const insertAll = async (db: PgDb): Promise<void> => {
      for (const d of data) {
        await db.query(
          'INSERT INTO password_resets (id, username, expires) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
          [d._id || d.id, d.username, importedExpiry(d.expires)]
        );
      }
    };
    // All or nothing, as on SQLite, when the connection offers transactions.
    const withTx = (this.db as PgDb & { withTransaction?: <T>(fn: (client: PgDb) => Promise<T>) => Promise<T> }).withTransaction;
    (withTx != null ? withTx.call(this.db, insertAll) : insertAll(this.db))
      .then(() => callback(null))
      .catch(callback);
  }
}

function toDoc (row: ResetRow): ResetDoc {
  return { _id: row.id, username: row.username, expires: row.expires };
}

export { PasswordResetRequestsPG };
