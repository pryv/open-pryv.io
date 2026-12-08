/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';

import type { SqliteDb, SqliteStmt, SqliteRunResult as RunResult } from './types.ts';
const require = createRequire(import.meta.url);

const fs = require('fs');
const SQLite3 = require('better-sqlite3');
const concurrentSafeWrite = require('./concurrentSafeWrite.ts');

const { _internals } = require('./_internals.ts');

class DBIndex {
  db!: SqliteDb;
  queryGetIdForName!: SqliteStmt;
  queryGetNameForId!: SqliteStmt;
  queryGetAll!: SqliteStmt;
  queryInsert!: SqliteStmt;
  queryDeleteAll!: SqliteStmt;
  queryDeleteById!: SqliteStmt;
  queryRename!: SqliteStmt;
  queryGetIdForAlias!: SqliteStmt;
  queryGetAliasesForId!: SqliteStmt;
  queryInsertAlias!: SqliteStmt;
  queryDeleteAlias!: SqliteStmt;
  queryDeleteAliasesById!: SqliteStmt;
  queryDeleteAllAliases!: SqliteStmt;

  async init (): Promise<void> {
    const basePath = (_internals.config as { path: string }).path;
    fs.mkdirSync(basePath, { recursive: true });

    this.db = new SQLite3(basePath + '/user-index.db');
    await concurrentSafeWrite.initWALAndConcurrentSafeWriteCapabilities(this.db);

    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE TABLE IF NOT EXISTS id4name (username TEXT PRIMARY KEY, userId TEXT NOT NULL);').run();
    });
    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE INDEX IF NOT EXISTS id4name_id ON id4name(userId);').run();
    });
    await this.ensureUniqueUserIds();
    // Alias index (many aliases : one userId), kept apart from id4name so the
    // 1:1 username<->userId mapping stays canonical.
    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE TABLE IF NOT EXISTS alias4id (alias TEXT PRIMARY KEY, userId TEXT NOT NULL);').run();
    });
    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE INDEX IF NOT EXISTS alias4id_id ON alias4id(userId);').run();
    });

    this.queryGetIdForName = this.db.prepare('SELECT userId FROM id4name WHERE username = ?');
    this.queryGetNameForId = this.db.prepare('SELECT username FROM id4name WHERE userId = ?');
    this.queryInsert = this.db.prepare('INSERT INTO id4name (username, userId) VALUES (@username, @userId)');
    this.queryGetAll = this.db.prepare('SELECT username, userId FROM id4name');
    this.queryDeleteById = this.db.prepare('DELETE FROM id4name WHERE userId = @userId');
    this.queryDeleteAll = this.db.prepare('DELETE FROM id4name');
    this.queryRename = this.db.prepare('UPDATE id4name SET username = @newUsername WHERE username = @oldUsername');

    this.queryGetIdForAlias = this.db.prepare('SELECT userId FROM alias4id WHERE alias = ?');
    this.queryGetAliasesForId = this.db.prepare('SELECT alias FROM alias4id WHERE userId = ?');
    this.queryInsertAlias = this.db.prepare('INSERT INTO alias4id (alias, userId) VALUES (@alias, @userId)');
    this.queryDeleteAlias = this.db.prepare('DELETE FROM alias4id WHERE alias = @alias AND userId = @userId');
    this.queryDeleteAliasesById = this.db.prepare('DELETE FROM alias4id WHERE userId = @userId');
    this.queryDeleteAllAliases = this.db.prepare('DELETE FROM alias4id');
  }

  /**
   * The username map is 1:1, as on PostgreSQL (`users_index.user_id UNIQUE`):
   * a user id is under one username. A file written before this index existed
   * may list a user id under several usernames: the index is then not
   * created, and the start is refused with the rows to fix by hand (keep the
   * canonical username of each id; the others can become aliases).
   */
  async ensureUniqueUserIds (): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      this.db.transaction(() => {
        const exists = this.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'id4name_userId_unique\'').get();
        if (exists != null) return;
        const duplicates = this.db.prepare('SELECT userId, group_concat(username, \', \') AS usernames FROM id4name GROUP BY userId HAVING COUNT(*) > 1')
          .all() as Array<{ userId: string, usernames: string }>;
        if (duplicates.length > 0) {
          throw new Error('Users index (user-index.db): ' + duplicates.length + ' user id(s) listed under several usernames, ' +
            'which the index refuses from this release on: ' +
            duplicates.map((d) => `user id "${d.userId}" under ${d.usernames}`).join('; ') +
            '. Keep one username per user id (the others can be added back as aliases), then start again.');
        }
        this.db.prepare('CREATE UNIQUE INDEX id4name_userId_unique ON id4name(userId)').run();
      }).immediate();
    });
  }

  async getIdForName (username: string): Promise<string | undefined> {
    return this.queryGetIdForName.get(username)?.userId as string | undefined;
  }

  async getNameForId (userId: string): Promise<string | undefined> {
    return this.queryGetNameForId.get(userId)?.username as string | undefined;
  }

  async addUser (username: string, userId: string): Promise<RunResult | null> {
    let result: RunResult | null = null;
    await concurrentSafeWrite.execute(() => {
      result = this.queryInsert.run({ username, userId });
    });
    return result;
  }

  async deleteById (userId: string): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteById.run({ userId });
    });
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteAliasesById.run({ userId });
    });
  }

  async renameUser (oldUsername: string, newUsername: string): Promise<boolean> {
    let result: RunResult | null = null;
    await concurrentSafeWrite.execute(() => {
      result = this.queryRename.run({ oldUsername, newUsername });
    });
    return ((result as RunResult | null)?.changes ?? 0) > 0;
  }

  /**
   * @returns An object whose keys are the usernames and values are the user ids.
   */
  async getAllByUsername (): Promise<Record<string, string>> {
    const users: Record<string, string> = {};
    for (const user of this.queryGetAll.iterate() as Iterable<{ username: string, userId: string }>) {
      users[user.username] = user.userId;
    }
    return users;
  }

  async deleteAll (): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteAll.run();
    });
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteAllAliases.run();
    });
  }

  // --- Alias index --- //

  async addAlias (alias: string, userId: string): Promise<RunResult | null> {
    let result: RunResult | null = null;
    await concurrentSafeWrite.execute(() => {
      result = this.queryInsertAlias.run({ alias, userId });
    });
    return result;
  }

  async getIdForAlias (alias: string): Promise<string | undefined> {
    return this.queryGetIdForAlias.get(alias)?.userId as string | undefined;
  }

  async getAliasesForId (userId: string): Promise<string[]> {
    const aliases: string[] = [];
    for (const row of this.queryGetAliasesForId.iterate(userId) as Iterable<{ alias: string }>) {
      aliases.push(row.alias);
    }
    return aliases;
  }

  async deleteAlias (alias: string, userId: string): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteAlias.run({ alias, userId });
    });
  }

  async deleteAliasesForId (userId: string): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      return this.queryDeleteAliasesById.run({ userId });
    });
  }

  // --- Migration methods --- //

  async exportAll (): Promise<Record<string, string>> {
    return await this.getAllByUsername();
  }

  /** One transaction: a username or user id already indexed (or repeated)
   *  refuses the whole import, nothing written (as on PostgreSQL). */
  async importAll (data: Record<string, string>): Promise<void> {
    const entries = Object.entries(data ?? {});
    if (entries.length === 0) return;
    await concurrentSafeWrite.execute(() => {
      this.db.transaction(() => {
        for (const [username, userId] of entries) this.queryInsert.run({ username, userId });
      }).immediate();
    });
  }

  async clearAll (): Promise<void> {
    return await this.deleteAll();
  }
}

export { DBIndex };
