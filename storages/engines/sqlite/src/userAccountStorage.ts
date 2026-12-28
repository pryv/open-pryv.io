/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * SQLite storage for per-user data such as:
 * - Password and password history
 * - Per-store key-value data
 * - Account fields, with their history
 * The DB file is located in the root of each user account folder.
 */

import { createRequire } from 'node:module';
import { fileIdentity } from './fileIdentity.ts';
import { closeQuietly } from './closeQuietly.ts';
const require = createRequire(import.meta.url);

const SQLite3 = require('better-sqlite3');
const { LRUCache: LRU } = require('lru-cache');
const timestamp = require('unix-timestamp');
const { _internals } = require('./_internals.ts');
const concurrentSafeWrite = require('./concurrentSafeWrite.ts');
const encryption = require('utils').encryption;
const { STORE_KEY_VALUES_FORMAT } = require('../../../interfaces/baseStorage/UserAccountStorage.ts');

/** Same-instant writes of one account field placed after each other, at most. */
const MAX_SAME_TIME_RETRIES = 10;

const CACHE_SIZE = 100;
const logger = _internals.lazyLogger('sqlite-account-storage');
const VERSION = '1.0.0';
const DB_OPTIONS = {};

type SQLite3Instance = { prepare: (sql: string) => { run: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => Record<string, unknown> | undefined; iterate: (...args: unknown[]) => Iterable<Record<string, unknown>> }; pragma: (s: string) => unknown; unsafeMode: (b: boolean) => unknown; close: () => void; transaction: (fn: () => void) => { (): void; immediate: () => void } };

/** A cached connection and the identity of the file it was opened on. */
interface CachedAccountDb { db: SQLite3Instance; dbPath: string; fileId: string | null }

let dbCache: InstanceType<typeof LRU> | null = null;
/** Opens in progress, shared by concurrent callers for the same account. */
const pendingOpens: Map<string, Promise<SQLite3Instance>> = new Map();

const InitStates = {
  NOT_INITIALIZED: -1,
  INITIALIZING: 0,
  READY: 1
};
let initState: number = InitStates.NOT_INITIALIZED;

const userAccountStorage = _internals.createUserAccountStorage({
  init,
  addPasswordHash,
  getPasswordHash,
  getCurrentPasswordTime,
  passwordExistsInHistory,
  clearHistory,
  getKeyValueDataForStore,
  getAccountFields,
  getAccountFieldsWithMeta,
  getAccountField,
  getAccountFieldForUsers,
  setAccountField,
  getAccountFieldHistory,
  deleteAccountField,
  rewriteAccountFieldValue,
  _getPasswordHistory,
  _getAllStoreData,
  _clearStoreData,
  _exportAll,
  _importAll,
  _clearAll,
  closeUser
});

export { userAccountStorage };

async function init () {
  while (initState === InitStates.INITIALIZING) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (initState === InitStates.READY) {
    return;
  }
  initState = InitStates.INITIALIZING;

  await _internals.userLocalDirectory.init();

  dbCache = new LRU({
    max: CACHE_SIZE,
    dispose: function (entry: CachedAccountDb, key: string) { closeQuietly(() => entry.db.close(), logger, 'account database of ' + key); }
  });

  initState = InitStates.READY;
}

// PASSWORD MANAGEMENT

async function getPasswordHash (userId: string): Promise<string | undefined> {
  const db = await getUserDB(userId);
  const last = db.prepare('SELECT hash FROM passwords ORDER BY time DESC LIMIT 1').get() as { hash: string } | undefined;
  return last?.hash;
}

async function addPasswordHash (userId: string, passwordHash: string, createdBy: string, time: number = timestamp.now()): Promise<{ time: number, hash: string, createdBy: string }> {
  const db = await getUserDB(userId);
  const result = { time, hash: passwordHash, createdBy };
  await concurrentSafeWrite.execute(() => {
    db.prepare('INSERT INTO passwords (time, hash, createdBy) VALUES (@time, @hash, @createdBy)').run(result);
  });
  return result;
}

async function getCurrentPasswordTime (userId: string): Promise<number> {
  const db = await getUserDB(userId);
  const last = db.prepare('SELECT hash, time FROM passwords ORDER BY time DESC LIMIT 1').get() as { hash: string; time: number } | undefined;
  if (!last) {
    throw new Error(`No password found in database for user id "${userId}"`);
  }
  return last.time;
}

async function passwordExistsInHistory (userId: string, password: string, historyLength: number): Promise<boolean> {
  const db = await getUserDB(userId);
  const getLastN = db.prepare('SELECT hash, time FROM passwords ORDER BY time DESC LIMIT ?');
  for (const entry of getLastN.iterate(historyLength) as Iterable<{ hash: string, time: number }>) {
    if (await encryption.compare(password, entry.hash)) {
      return true;
    }
  }
  return false;
}

// ACCOUNT FIELDS

async function getAccountFields (userId: string): Promise<Record<string, unknown>> {
  const db = await getUserDB(userId);
  // Get the latest value per field (highest time wins)
  const rows = db.prepare(
    'SELECT field, value FROM account_fields WHERE (field, time) IN ' +
    '(SELECT field, MAX(time) FROM account_fields GROUP BY field)'
  ).all();
  const fields: Record<string, unknown> = {};
  for (const row of rows as Array<{ field: string, value: string }>) {
    fields[row.field] = JSON.parse(row.value);
  }
  return fields;
}

async function getAccountFieldsWithMeta (userId: string): Promise<Record<string, { value: unknown, time: number, createdBy: string, firstTime: number }>> {
  const db = await getUserDB(userId);
  // Latest entry per field, plus the time of its first entry
  const rows = db.prepare(
    'SELECT a.field, a.value, a.time, a.createdBy, ' +
    '(SELECT MIN(b.time) FROM account_fields b WHERE b.field = a.field) AS firstTime ' +
    'FROM account_fields a WHERE (a.field, a.time) IN ' +
    '(SELECT field, MAX(time) FROM account_fields GROUP BY field)'
  ).all() as Array<{ field: string, value: string, time: number, createdBy: string, firstTime: number }>;
  const fields: Record<string, { value: unknown, time: number, createdBy: string, firstTime: number }> = {};
  for (const row of rows) {
    fields[row.field] = { value: JSON.parse(row.value), time: row.time, createdBy: row.createdBy, firstTime: row.firstTime };
  }
  return fields;
}

async function getAccountField (userId: string, field: string): Promise<unknown | null> {
  const db = await getUserDB(userId);
  const row = db.prepare(
    'SELECT value FROM account_fields WHERE field = ? ORDER BY time DESC LIMIT 1'
  ).get(field) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : null;
}

/** Each account has its own file: one read per account, as `getAccountField`. */
async function getAccountFieldForUsers (userIds: string[], field: string): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  for (const userId of userIds) {
    const value = await getAccountField(userId, field);
    if (value != null) out.set(userId, value);
  }
  return out;
}

async function setAccountField (userId: string, field: string, value: unknown, createdBy: string, time: number = timestamp.now()): Promise<{ field: string, value: unknown, time: number, createdBy: string }> {
  const db = await getUserDB(userId);
  const item = { field, value: JSON.stringify(value), time, createdBy };
  // Versions are keyed by their time (seconds, to the millisecond): a write
  // landing on the same instant as another version of the field goes one
  // millisecond after it.
  for (let attempt = 0; ; attempt++) {
    try {
      await concurrentSafeWrite.execute(() => {
        db.prepare(
          'INSERT INTO account_fields (field, value, time, createdBy) VALUES (@field, @value, @time, @createdBy)'
        ).run(item);
      });
      return { field, value, time: item.time, createdBy };
    } catch (err) {
      if ((err as { code?: string }).code !== 'SQLITE_CONSTRAINT_PRIMARYKEY' || attempt >= MAX_SAME_TIME_RETRIES) throw err;
      item.time = Math.round((item.time + 0.001) * 1000) / 1000;
    }
  }
}

async function getAccountFieldHistory (userId: string, field: string, limit?: number): Promise<Array<{ value: unknown, time: number, createdBy: string }>> {
  const db = await getUserDB(userId);
  let stmt;
  let rows: Array<{ value: string; time: number; createdBy: string }>;
  if (limit != null) {
    stmt = db.prepare('SELECT value, time, createdBy FROM account_fields WHERE field = ? ORDER BY time DESC LIMIT ?');
    rows = stmt.all(field, limit) as Array<{ value: string; time: number; createdBy: string }>;
  } else {
    stmt = db.prepare('SELECT value, time, createdBy FROM account_fields WHERE field = ? ORDER BY time DESC');
    rows = stmt.all(field) as Array<{ value: string; time: number; createdBy: string }>;
  }
  return rows.map(r => ({ value: JSON.parse(r.value), time: r.time, createdBy: r.createdBy }));
}

async function deleteAccountField (userId: string, field: string): Promise<void> {
  const db = await getUserDB(userId);
  await concurrentSafeWrite.execute(() => {
    db.prepare('DELETE FROM account_fields WHERE field = ?').run(field);
  });
}

async function rewriteAccountFieldValue (userId: string, field: string, expected: unknown, next: unknown): Promise<boolean> {
  const db = await getUserDB(userId);
  let changes = 0;
  // One statement: the latest version, only while it holds `expected` (the stored JSON text).
  await concurrentSafeWrite.execute(() => {
    const res = db.prepare(
      'UPDATE account_fields SET value = ? WHERE field = ? AND value = ? AND time = (SELECT MAX(time) FROM account_fields WHERE field = ?)'
    ).run(JSON.stringify(next), field, JSON.stringify(expected), field) as { changes: number };
    changes = res.changes;
  });
  return changes === 1;
}

/**
 * Retrieve all password history, used for migration
 */
async function _getPasswordHistory (userId: string): Promise<Array<{ hash: string; time: number; createdBy: string }>> {
  const db = await getUserDB(userId);
  const res: Array<{ hash: string; time: number; createdBy: string }> = [];
  const getALL = db.prepare('SELECT hash, time, createdBy FROM passwords ORDER BY time');
  for (const entry of getALL.iterate()) {
    res.push(entry as { hash: string; time: number; createdBy: string });
  }
  return res;
}

/**
 * Retrieve all store data, used for migration
 */
async function _getAllStoreData (userId: string): Promise<Array<{ storeId: string; key: string; value: string }>> {
  const db = await getUserDB(userId);
  const res: Array<{ storeId: string; key: string; value: string }> = [];
  const getALL = db.prepare('SELECT * FROM storeKeyValueData ORDER BY storeId, key');
  for (const entry of getALL.iterate()) {
    res.push(entry as { storeId: string; key: string; value: string });
  }
  return res;
}

/**
 * Clear store data for user, used for migration
 */
async function _clearStoreData (userId: string): Promise<void> {
  const db = await getUserDB(userId);
  await concurrentSafeWrite.execute(() => {
    db.prepare('DELETE FROM storeKeyValueData').run();
  });
}

// PER-STORE KEY-VALUE DB

function getKeyValueDataForStore (storeId: string): StoreKeyValueData {
  return new StoreKeyValueData(storeId);
}

class StoreKeyValueData {
  storeId: string;

  constructor (storeId: string) {
    this.storeId = storeId;
  }

  async getAll (userId: string): Promise<Record<string, unknown>> {
    const db = await getUserDB(userId);
    const query = db.prepare('SELECT key, value FROM storeKeyValueData WHERE storeId = @storeId');
    const res: Record<string, unknown> = {};
    for (const item of query.iterate({ storeId: this.storeId }) as Iterable<{ key: string, value: string }>) {
      res[item.key] = JSON.parse(item.value);
    }
    return res;
  }

  /** Each account has its own file: one read per account, as `getAll`. */
  async getAllForUsers (userIds: string[]): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    for (const userId of userIds) {
      const all = await this.getAll(userId);
      if (Object.keys(all).length > 0) out.set(userId, all);
    }
    return out;
  }

  async get (userId: string, key: string): Promise<unknown | null> {
    const db = await getUserDB(userId);
    const res = db.prepare('SELECT value FROM storeKeyValueData WHERE storeId = @storeId AND key = @key').get({
      storeId: this.storeId,
      key
    }) as { value?: string } | undefined;
    if (res?.value == null) return null;
    return JSON.parse(res.value);
  }

  async set (userId: string, key: string, value: unknown): Promise<void> {
    const db = await getUserDB(userId);
    if (value == null) {
      await concurrentSafeWrite.execute(() => {
        db.prepare('DELETE FROM storeKeyValueData WHERE storeId = @storeId AND key = @key').run({
          storeId: this.storeId,
          key
        });
      });
    } else {
      const valueStr = JSON.stringify(value);
      await concurrentSafeWrite.execute(() => {
        db.prepare('REPLACE INTO storeKeyValueData (storeId, key, value) VALUES (@storeId, @key, @value)').run({
          storeId: this.storeId,
          key,
          value: valueStr
        });
      });
    }
  }
}

// COMMON FUNCTIONS

/**
 * Delete the user's password history (tests, and `_clearAll`).
 */
async function clearHistory (userId: string): Promise<void> {
  const db = await getUserDB(userId);
  await concurrentSafeWrite.execute(() => {
    db.prepare('DELETE FROM passwords').run();
  });
}

// MIGRATION METHODS

/**
 * Store key-values are exported as values (format `STORE_KEY_VALUES_FORMAT`,
 * as on PostgreSQL), not as their stored JSON text. A stored text that does
 * not parse (written raw by an earlier import; `get` cannot read it either)
 * is exported as that string. The order is the one of every engine:
 * passwords by time, store key-values by store then key, field versions by
 * field then time (names byte-wise).
 */
async function _exportAll (userId: string): Promise<{ storeKeyValuesFormat: number, passwords: Array<{ hash: string; time: number; createdBy: string }>, storeKeyValues: Array<{ storeId: string; key: string; value: unknown }>, accountFields: Array<{ field: string; value: unknown; time: number; createdBy: string }> }> {
  const passwords = await _getPasswordHistory(userId);
  const storeKeyValues = (await _getAllStoreData(userId)).map((kv) => {
    let value: unknown = kv.value;
    try { value = JSON.parse(kv.value); } catch { /* kept as stored */ }
    return { storeId: kv.storeId, key: kv.key, value };
  });
  const db = await getUserDB(userId);
  const accountFieldRows = db.prepare('SELECT field, value, time, createdBy FROM account_fields ORDER BY field, time').all() as Array<{ field: string; value: string; time: number; createdBy: string }>;
  const accountFields = accountFieldRows.map(r => ({ field: r.field, value: JSON.parse(r.value), time: r.time, createdBy: r.createdBy }));
  return { storeKeyValuesFormat: STORE_KEY_VALUES_FORMAT, passwords, storeKeyValues, accountFields };
}

// `created_by` (the PostgreSQL column spelling) is accepted as well as
// `createdBy`. Either may be absent: older
// SQLite exports omitted `createdBy` from the password history, and the
// PostgreSQL column is nullable.
type ImportData = {
  passwords?: Array<{ hash: string; createdBy?: string | null; created_by?: string | null; time: number }>;
  storeKeyValues?: Array<{ storeId: string; key: string; value: unknown }>;
  accountFields?: Array<{ field: string; value: unknown; createdBy?: string | null; created_by?: string | null; time: number }>;
};

/**
 * The SQLite `createdBy` columns are NOT NULL; an author the export does not
 * carry is stored as '' (unknown), the counterpart of PostgreSQL's NULL.
 */
function importedCreatedBy (item: { createdBy?: string | null; created_by?: string | null }): string {
  return item.createdBy ?? item.created_by ?? '';
}

/**
 * A restore, in one write transaction. It targets an empty account: an entry
 * already stored (password or field version at the same time, a key of a
 * store) refuses the whole import, nothing written (as on PostgreSQL). Field
 * versions keep their time: no same-instant shift as in `setAccountField`.
 */
async function _importAll (userId: string, data: ImportData): Promise<void> {
  const db = await getUserDB(userId);
  await concurrentSafeWrite.execute(() => {
    db.transaction(() => {
      const password = db.prepare('INSERT INTO passwords (time, hash, createdBy) VALUES (?, ?, ?)');
      for (const p of data.passwords ?? []) {
        password.run(p.time, p.hash, importedCreatedBy(p));
      }
      // Store key-values: each value as itself, stored as its JSON text
      // (`storeKeyValuesAsValues` turns an earlier SQLite export's text into
      // values first). A null value is no entry, as with `set`.
      const keyValue = db.prepare('INSERT INTO storeKeyValueData (storeId, key, value) VALUES (?, ?, ?)');
      for (const kv of data.storeKeyValues ?? []) {
        if (kv.value == null) continue;
        keyValue.run(kv.storeId, kv.key, JSON.stringify(kv.value));
      }
      const field = db.prepare('INSERT INTO account_fields (field, value, time, createdBy) VALUES (?, ?, ?, ?)');
      for (const af of data.accountFields ?? []) {
        field.run(af.field, JSON.stringify(af.value), af.time, importedCreatedBy(af));
      }
    }).immediate();
  });
}

async function _clearAll (userId: string): Promise<void> {
  await clearHistory(userId);
  await _clearStoreData(userId);
  const db = await getUserDB(userId);
  await concurrentSafeWrite.execute(() => {
    db.prepare('DELETE FROM account_fields').run();
  });
}

/**
 * Drop this process's cached connection to the user's account file (the
 * account deletion calls it before wiping the user directory), so the
 * erased file is not held open here.
 */
function closeUser (userId: string): void {
  dbCache?.delete(userId); // dispose closes the connection
}

// DB HELPERS

/**
 * A cached connection is only reused while it still points at the file on
 * disk (see `fileIdentity`): when another process deleted or replaced the
 * account file (account deletion, restore), the stale connection is closed
 * and the file opened again. Costs one `stat` per call. A connection that
 * left the cache during that `stat` (evicted, `closeUser`) was closed by its
 * removal: it is never handed out.
 */
async function getUserDB (userId: string): Promise<SQLite3Instance> {
  const cached = dbCache!.get(userId) as CachedAccountDb | undefined;
  if (cached != null) {
    const sameFile = cached.fileId != null && await fileIdentity(cached.dbPath) === cached.fileId;
    const stillCached = dbCache!.get(userId) === cached;
    if (sameFile && stillCached) return cached.db;
    // Another caller may have reopened it while we were checking.
    if (stillCached) dbCache!.delete(userId); // dispose closes the stale connection
  }
  const current = dbCache!.get(userId) as CachedAccountDb | undefined;
  if (current != null) return current.db;
  // Open once for all concurrent callers: a second `set` would dispose
  // (close) the first connection while its caller still uses it.
  let pending = pendingOpens.get(userId);
  if (pending == null) {
    pending = openUserDB(userId).finally(() => { pendingOpens.delete(userId); });
    pendingOpens.set(userId, pending);
  }
  return await pending;
}

async function openUserDB (userId: string): Promise<SQLite3Instance> {
  // Refused for a database not there yet in an erased account's kept directory.
  const dbPath: string = await _internals.userLocalDirectory.ensureUserFile(userId, `account-${VERSION}.sqlite`);
  const db = new SQLite3(dbPath, DB_OPTIONS);
  let fileId: string | null;
  try {
    // Like the other per-user files: no busy timeout (it would block the event
    // loop while another process writes this account), every write retries
    // SQLITE_BUSY. While a write waits, the LRU may evict and close this
    // connection (CACHE_SIZE other accounts opened meanwhile): the write then
    // fails loudly ("connection is not open"), as with the other per-user caches.
    await concurrentSafeWrite.initWALAndConcurrentSafeWriteCapabilities(db);
    // Every statement is IF NOT EXISTS: re-running them all after SQLITE_BUSY is safe.
    await concurrentSafeWrite.execute(() => {
      db.prepare('CREATE TABLE IF NOT EXISTS passwords (time REAL PRIMARY KEY, hash TEXT NOT NULL, createdBy TEXT NOT NULL);').run();
      db.prepare('CREATE INDEX IF NOT EXISTS passwords_hash ON passwords(hash);').run();
      db.prepare('CREATE TABLE IF NOT EXISTS storeKeyValueData (storeId TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (storeId, key));').run();
      db.prepare('CREATE INDEX IF NOT EXISTS storeKeyValueData_storeId ON storeKeyValueData(storeId);').run();
      db.prepare('CREATE TABLE IF NOT EXISTS account_fields (field TEXT NOT NULL, value TEXT, time REAL NOT NULL, createdBy TEXT NOT NULL, PRIMARY KEY (field, time));').run();
      db.prepare('CREATE INDEX IF NOT EXISTS account_fields_field ON account_fields(field);').run();
    });
    fileId = await fileIdentity(dbPath);
  } catch (err) {
    db.close();
    throw err;
  }
  dbCache!.set(userId, { db, dbPath, fileId });
  return db;
}
