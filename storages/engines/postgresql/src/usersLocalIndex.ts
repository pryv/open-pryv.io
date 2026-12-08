/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * PostgreSQL implementation of UsersLocalIndexDB.
 * Uses the shared `users_index` and `alias_index` tables.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

type UsersIndexRow = { username: string; user_id: string };
type AliasIndexRow = { alias: string; user_id: string };
type PgDbLike = {
  ensureConnect: () => Promise<void>;
  query: (sql: string, params?: unknown[]) => Promise<{ rows: (UsersIndexRow & AliasIndexRow)[]; rowCount?: number | null }>;
  withTransaction: <T>(fn: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>) => Promise<T>;
};

class UsersLocalIndexPG {
  db!: PgDbLike; // set in init()

  async init (): Promise<void> {
    const { _internals } = require('./_internals.ts');
    this.db = _internals.databasePG as PgDbLike;
    await this.db.ensureConnect();
  }

  async addUser (username: string, userId: string): Promise<void> {
    await this.db.query(
      'INSERT INTO users_index (username, user_id) VALUES ($1, $2)',
      [username, userId]
    );
  }

  async renameUser (oldUsername: string, newUsername: string): Promise<boolean> {
    const res = await this.db.query(
      'UPDATE users_index SET username = $1 WHERE username = $2',
      [newUsername, oldUsername]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getIdForName (username: string): Promise<string | undefined> {
    const res = await this.db.query(
      'SELECT user_id FROM users_index WHERE username = $1',
      [username]
    );
    return res.rows.length > 0 ? res.rows[0].user_id : undefined;
  }

  async getNameForId (userId: string): Promise<string | undefined> {
    const res = await this.db.query(
      'SELECT username FROM users_index WHERE user_id = $1',
      [userId]
    );
    return res.rows.length > 0 ? res.rows[0].username : undefined;
  }

  async getAllByUsername (): Promise<Record<string, string>> {
    const res = await this.db.query('SELECT username, user_id FROM users_index');
    const result: Record<string, string> = {};
    for (const row of res.rows) {
      result[row.username] = row.user_id;
    }
    return result;
  }

  async deleteAll (): Promise<void> {
    await this.db.query('DELETE FROM users_index');
    await this.db.query('DELETE FROM alias_index');
  }

  async deleteById (userId: string): Promise<void> {
    await this.db.query('DELETE FROM users_index WHERE user_id = $1', [userId]);
    await this.db.query('DELETE FROM alias_index WHERE user_id = $1', [userId]);
  }

  // -- Migration methods --

  async exportAll (): Promise<Record<string, string>> {
    return await this.getAllByUsername();
  }

  /** One transaction: a username or user id already indexed (or repeated)
   *  refuses the whole import, nothing written (as on SQLite). */
  async importAll (data: Record<string, string>): Promise<void> {
    if (!data || Object.keys(data).length === 0) return;
    await this.db.withTransaction(async (client) => {
      for (const [username, userId] of Object.entries(data)) {
        await client.query('INSERT INTO users_index (username, user_id) VALUES ($1, $2)', [username, userId]);
      }
    });
  }

  async clearAll (): Promise<void> {
    await this.deleteAll();
  }

  // --- Alias index --- //

  async addAlias (alias: string, userId: string): Promise<void> {
    await this.db.query(
      'INSERT INTO alias_index (alias, user_id) VALUES ($1, $2)',
      [alias, userId]
    );
  }

  async getIdForAlias (alias: string): Promise<string | undefined> {
    const res = await this.db.query(
      'SELECT user_id FROM alias_index WHERE alias = $1',
      [alias]
    );
    return res.rows.length > 0 ? res.rows[0].user_id : undefined;
  }

  async getAliasesForId (userId: string): Promise<string[]> {
    const res = await this.db.query(
      'SELECT alias FROM alias_index WHERE user_id = $1',
      [userId]
    );
    return res.rows.map((row) => row.alias);
  }

  async deleteAlias (alias: string, userId: string): Promise<void> {
    await this.db.query('DELETE FROM alias_index WHERE alias = $1 AND user_id = $2', [alias, userId]);
  }

  async deleteAliasesForId (userId: string): Promise<void> {
    await this.db.query('DELETE FROM alias_index WHERE user_id = $1', [userId]);
  }
}

export { UsersLocalIndexPG };
