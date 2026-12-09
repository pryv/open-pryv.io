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

/** An SQL string literal. */
function sqlText (value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

/**
 * The refusal of a users index listing a user id under several usernames: each
 * such id with its usernames, and for each username that may be kept, the
 * `sqlite3` command that keeps it and moves the others to aliases (the core
 * stopped). Marked `bootFatal`: one clear line at start, no stack.
 */
function duplicateUserIdsError (filePath: string, rows: Array<{ userId: string, username: string }>): Error {
  const byId = new Map<string, string[]>();
  for (const { userId, username } of rows) byId.set(userId, [...(byId.get(userId) ?? []), username]);
  const lines: string[] = [];
  for (const [userId, usernames] of byId) {
    lines.push(`user id "${userId}" is listed under ${usernames.map((u) => `"${u}"`).join(', ')}:`);
    for (const keep of usernames) {
      const statements = usernames.filter((u) => u !== keep).map((u) =>
        `DELETE FROM id4name WHERE username = ${sqlText(u)}; INSERT INTO alias4id (alias, userId) VALUES (${sqlText(u)}, ${sqlText(userId)});`);
      lines.push(`  to keep "${keep}": sqlite3 -bail '${filePath}' "BEGIN; ${statements.join(' ')} COMMIT;"`);
    }
  }
  const message = `Users index (${filePath}): ${byId.size} user id(s) listed under several usernames, which the index refuses from this release on. ` +
    'With the core stopped, keep for each id the username the account answers to (the one its sign-in and the platform route to this core; ' +
    'the others are earlier names) and make the others aliases, which keeps them routed to the account, then start again:\n' + lines.join('\n');
  return Object.assign(new Error(message), { bootFatal: true });
}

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
    // Alias index (many aliases : one userId), kept apart from id4name so the
    // 1:1 username<->userId mapping stays canonical. Created before the check
    // below, whose message moves usernames into it.
    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE TABLE IF NOT EXISTS alias4id (alias TEXT PRIMARY KEY, userId TEXT NOT NULL);').run();
    });
    await concurrentSafeWrite.execute(() => {
      this.db.prepare('CREATE INDEX IF NOT EXISTS alias4id_id ON alias4id(userId);').run();
    });
    await this.ensureUniqueUserIds(basePath + '/user-index.db');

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
   * created, and the start is refused (`bootFatal`: the master, which opens
   * the index before it starts any worker, exits once with the message) with
   * the statements that fix the file: for each such id, keep the username the
   * account answers to and move the others to aliases. The non-unique index
   * the unique one replaces (`id4name_id`) is dropped.
   */
  async ensureUniqueUserIds (filePath: string = 'user-index.db'): Promise<void> {
    await concurrentSafeWrite.execute(() => {
      this.db.transaction(() => {
        const exists = this.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = \'id4name_userId_unique\'').get();
        if (exists == null) {
          const rows = this.db.prepare('SELECT userId, username FROM id4name WHERE userId IN (SELECT userId FROM id4name GROUP BY userId HAVING COUNT(*) > 1) ORDER BY userId, username')
            .all() as Array<{ userId: string, username: string }>;
          if (rows.length > 0) throw duplicateUserIdsError(filePath, rows);
          this.db.prepare('CREATE UNIQUE INDEX id4name_userId_unique ON id4name(userId)').run();
        }
        this.db.prepare('DROP INDEX IF EXISTS id4name_id').run();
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
