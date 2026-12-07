/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

type PgClient = {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
  release: (err?: unknown) => void;
};
type DbLike = { getClient: () => Promise<PgClient> };

/**
 * PostgreSQL transaction wrapper for the DataStore: `init()` takes a pooled
 * client and opens the transaction, `exec()` runs the function on it, then
 * commits (rolls back on error) and gives the client back.
 */
class LocalTransactionPG {
  db: DbLike;
  client: PgClient | null;

  constructor (db: DbLike) {
    this.db = db;
    this.client = null;
  }

  async init (): Promise<void> {
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');
    } catch (err) {
      // No transaction to run: the client goes back now (discarded, its state
      // unknown), or its pool slot would be held until restart.
      client.release(err);
      throw err;
    }
    this.client = client;
  }

  async exec (func: (tx: LocalTransactionPG) => Promise<void>): Promise<void> {
    let broken = false;
    try {
      await func(this);
      await this.client!.query('COMMIT');
    } catch (err) {
      // Best effort: on a terminated connection the rollback fails too, and
      // must not hide the original cause.
      try {
        await this.client!.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = true;
      }
      throw err;
    } finally {
      this.client!.release(broken ? new Error('transaction rollback failed; discarding client') : undefined);
      this.client = null;
    }
  }

  async query (text: string, params?: unknown[]): Promise<unknown> {
    return this.client!.query(text, params);
  }
}

export { LocalTransactionPG };
