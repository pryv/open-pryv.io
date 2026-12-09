/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, Query, UpdateData, QueryOp, FindOptions, StoredItem as StoredItemBase, SizeFigure } from '../../../../interfaces/_shared/types.ts';
import type { UserStorage } from '../../../../interfaces/baseStorage/UserStorage.ts';
import type { JsonGuard, JsonSet } from '../../../../interfaces/_shared/jsonPath.ts';

// ---- Precise document-store types (untyped-document ↔ typed-SQL boundary) ----
// Query / UpdateData / QueryOp come from interfaces/_shared/types.ts.

import type { SqlParam, SqliteDb } from '../types.ts';
const require = createRequire(import.meta.url);

const concurrentSafeWrite = require('../concurrentSafeWrite.ts');
const { UserBaseStorageDb } = require('../userBaseStorage/UserBaseStorageDb.ts');
const { splitUpdatePath, assertKnownUpdateOperators } = require('../../../../interfaces/_shared/updatePath.ts');
const { assertCompareAndSet } = require('../../../../interfaces/_shared/jsonPath.ts');

type Options = FindOptions;

/**
 * SQLite narrowing of the shared StoredItem: `id`/`headId`/`deleted` are
 * promoted to SQL columns (so they must be bind-able), everything else is
 * packed into the JSON `data` column.
 */
type SqliteStoredItem = StoredItemBase & { headId?: SqlParam, deleted?: SqlParam };

/** A row read back from a baseStorage table. */
type DbRow = { id: string, head_id?: number | string | null, deleted?: number | null, data?: string, cnt?: number, [k: string]: unknown };
/** The per-user handle returned by `userDb()`: only `.db` is touched downstream. */
type UserDb = { db: SqliteDb, userId?: string | null, readyTables?: Set<string> };
/** A user's database file as `openUserDb` gives it (UserBaseStorageDb). */
type UserFileDb = UserDb & { ensureTable: (name: string | null, opts: { withDeleted: boolean, withHeadId: boolean }) => Promise<void> };

/**
 * Columns stored as proper SQL columns (vs packed into `data` JSON): the ones
 * the implicit filters use, SQL columns in the PostgreSQL engine too.
 */
const COL_SET = new Set(['id', 'headId', 'deleted']);

function isColColumn (name: string): boolean {
  return COL_SET.has(name);
}

function colSql (name: string): string {
  if (name === 'headId') return 'head_id';
  return name;
}

/**
 * Decorate a better-sqlite3 write error with the same duplicate-detection
 * contract the PostgreSQL engine sets (`isDuplicate` + `isDuplicateIndex`), so
 * a consumer can map a primary-key / unique violation to `item-already-exists`
 * uniformly across engines instead of leaking the raw engine error. Mirrors
 * `DatabasePG.handleDuplicateError`; `AccessesSQLite` already shims the same
 * shape for its JS-level pre-checks.
 */
function decorateSQLiteDuplicateError (err: unknown): void {
  const e = err as { code?: string, message?: string, isDuplicate?: boolean, isDuplicateIndex?: (key: string) => boolean };
  if (e.isDuplicate === true) return; // already shaped (a check made in code)
  const isDup = e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e.code === 'SQLITE_CONSTRAINT_UNIQUE';
  e.isDuplicate = isDup;
  e.isDuplicateIndex = (key: string): boolean => {
    if (!isDup || typeof e.message !== 'string') return false;
    return e.message.toLowerCase().includes(key.toLowerCase());
  };
}

/**
 * SQLite implementation of the engine-agnostic UserStorage base.
 *
 * Storage shape: each user has their own SQLite file (managed by
 * UserBaseStorageDb). Each collection lives in a table within that file,
 * with id + headId + deleted as proper columns and everything else in a
 * JSON `data` column queried via json_extract.
 *
 * Generic over the stored item shape `TItem`, mirroring the
 * `UserStorage<T>` contract: collection subclasses bind `TItem` (e.g.
 * `extends BaseStorageSQLite<StoredAccess>`) so the CRUD callbacks carry
 * the collection's item type. The runtime truth backing this: every read
 * path dispatches through `this.rowToItem` (overridden per collection),
 * so results genuinely are `TItem`.
 *
 * Subclasses declare:
 *   this.tableName
 *   this.hasDeletedCol  (default true)
 *   this.hasHeadIdCol   (default false)
 *   this.idField        (kept for API compat; the SQLite column is always `id`)
 *   this.defaultSort    (optional)
 *
 * applyDefaults(item) can be overridden to inject defaults at insertOne.
 *
 * Transaction support: the read-modify-write helpers used inside a transaction
 * come in `_<method>Sync(udb, …)` variants that take an already-acquired `udb`
 * and run synchronously. A subclass composing several statements atomically
 * acquires `udb` once (via `_userDbAndWrite`) and runs the `_<method>Sync` calls
 * inside a single `udb.db.transaction(() => …).immediate()` so no other connection can
 * observe an intermediate row (better-sqlite3 transactions cannot span awaits,
 * hence the fully-synchronous cores).
 */
class BaseStorageSQLite<TItem extends SqliteStoredItem = SqliteStoredItem> implements UserStorage<TItem> {
  tableName: string | null = null;
  idField: string = 'id';
  defaultSort: string | null = null;
  hasDeletedCol: boolean = true;
  hasHeadIdCol: boolean = false;

  // ---- Helpers ----

  getUserIdFromUserOrUserId (userOrUserId: UserOrId): string {
    if (typeof userOrUserId === 'string') return userOrUserId;
    return userOrUserId.id;
  }

  getCollectionInfo (userOrUserId: UserOrId): { name: string | null, useUserId: string } {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    return { name: this.tableName, useUserId: userId };
  }

  /** Subclasses override to complete partial items (mint ids, defaults). The
   *  base copy-through cast is honest for the default `TItem = SqliteStoredItem`
   *  (all fields optional); collection subclasses MUST refine when `TItem`
   *  has required fields. */
  applyDefaults (item: Partial<TItem>): TItem {
    return Object.assign({}, item) as TItem;
  }

  /** The user's database file holding this collection's table (another store's file in a subclass). */
  openUserDb (userId: string): Promise<UserFileDb> {
    return UserBaseStorageDb.forUser(userId);
  }

  private async userDb (userOrUserId: UserOrId): Promise<UserDb> {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const udb = await this.openUserDb(userId);
    await udb.ensureTable(this.tableName, {
      withDeleted: this.hasDeletedCol,
      withHeadId: this.hasHeadIdCol
    });
    await this.onUserDbReady(udb);
    return udb;
  }

  /** Subclasses override to check or convert the rows of a user's database
   *  once per opened handle, before its first use (see `UserBaseStorageDb.readyTables`). */
  protected async onUserDbReady (_udb: UserDb): Promise<void> {}

  // ---- Row ↔ item mapping ----

  /** `userId`: the owner of the database the row was read from (a collection
   *  whose stored form depends on it, accesses, needs it). */
  rowToItem (row: DbRow | null | undefined, _userId?: string | null): TItem | null {
    if (!row) return null;
    const dataJson = row.data ? JSON.parse(row.data) : {};
    const item: SqliteStoredItem = Object.assign({}, dataJson);
    item.id = row.id;
    if (this.hasHeadIdCol && row.head_id != null) item.headId = row.head_id;
    if (this.hasDeletedCol && row.deleted != null) item.deleted = row.deleted;
    // The single document↔row boundary cast: rows of this collection's
    // table are `TItem` by construction (subclass overrides refine further).
    return item as TItem;
  }

  rowsToItems (rows: DbRow[], userId?: string | null): Array<TItem | null> {
    return rows.map((r) => this.rowToItem(r, userId));
  }

  /** `userId`: see `rowToItem`. */
  protected itemToRow (item: SqliteStoredItem, _userId?: string | null): { id: string, head_id: SqlParam, deleted: SqlParam, data: string } {
    const copy = Object.assign({}, item);
    // Document field → column-type narrowing (the document↔column boundary).
    const id = copy.id as string;
    delete copy.id;
    const headId: SqlParam = this.hasHeadIdCol ? (copy.headId ?? null) : null;
    delete copy.headId;
    const deleted: SqlParam = this.hasDeletedCol ? (copy.deleted ?? null) : null;
    delete copy.deleted;
    return { id, head_id: headId, deleted, data: JSON.stringify(copy) };
  }

  // ---- Query translation ----

  /**
   * Translates a mongo-style `query` to a SQL `WHERE` fragment + bound params.
   * Indexed columns (id, headId, deleted) are read directly; everything else
   * uses json_extract(data, '$.<prop>').
   *
   * Supported operators per field: equality, $eq, $ne, $gt, $gte, $lt, $lte,
   * $in, $type ('null' / 'number' map to IS NULL / IS NOT NULL). Top-level
   * $or supported. `userId`: see `rowToItem`.
   */
  buildWhere (query: Query, _userId?: string | null): { sql: string, params: SqlParam[] } {
    const conditions: string[] = [];
    const params: SqlParam[] = [];

    const pushFieldOp = (lvalue: string, op: string, val: unknown): void => {
      conditions.push(`${lvalue} ${op} ?`);
      params.push(this.paramFor(val));
    };

    const lvalueFor = (prop: string): string => {
      if (isColColumn(prop)) return colSql(prop);
      return `json_extract(data, '$.${prop}')`;
    };

    for (const [prop, val] of Object.entries(query)) {
      if (prop === '$or') {
        const orParts: string[] = [];
        for (const clause of val as Array<Record<string, unknown>>) {
          const subConds: string[] = [];
          for (const [k, v] of Object.entries(clause)) {
            const lv = lvalueFor(k);
            if (v === null) {
              subConds.push(`${lv} IS NULL`);
            } else if (typeof v === 'object' && !Array.isArray(v) && v !== null) {
              this.translateOps(lv, v as QueryOp, subConds, params);
            } else {
              subConds.push(`${lv} = ?`);
              params.push(this.paramFor(v));
            }
          }
          if (subConds.length > 0) orParts.push('(' + subConds.join(' AND ') + ')');
        }
        if (orParts.length > 0) conditions.push('(' + orParts.join(' OR ') + ')');
        continue;
      }

      const lv = lvalueFor(prop);
      if (val === null) {
        conditions.push(`${lv} IS NULL`);
      } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        this.translateOps(lv, val as QueryOp, conditions, params);
      } else {
        pushFieldOp(lv, '=', val);
      }
    }

    const sql = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
    return { sql, params };
  }

  private translateOps (lvalue: string, val: QueryOp, conds: string[], params: SqlParam[]): void {
    if (val.$eq !== undefined) {
      if (val.$eq === null) conds.push(`${lvalue} IS NULL`);
      else { conds.push(`${lvalue} = ?`); params.push(this.paramFor(val.$eq)); }
    }
    if (val.$ne !== undefined) {
      if (val.$ne === null) conds.push(`${lvalue} IS NOT NULL`);
      else { conds.push(`${lvalue} != ?`); params.push(this.paramFor(val.$ne)); }
    }
    if (val.$gt !== undefined) { conds.push(`${lvalue} > ?`); params.push(this.paramFor(val.$gt)); }
    if (val.$gte !== undefined) { conds.push(`${lvalue} >= ?`); params.push(this.paramFor(val.$gte)); }
    if (val.$lt !== undefined) { conds.push(`${lvalue} < ?`); params.push(this.paramFor(val.$lt)); }
    if (val.$lte !== undefined) { conds.push(`${lvalue} <= ?`); params.push(this.paramFor(val.$lte)); }
    if (val.$in !== undefined) {
      const placeholders = val.$in.map(() => '?').join(', ');
      conds.push(`${lvalue} IN (${placeholders})`);
      for (const item of val.$in) params.push(this.paramFor(item));
    }
    if (val.$type !== undefined) {
      if (val.$type === 'null') conds.push(`${lvalue} IS NULL`);
      else if (val.$type === 'number') conds.push(`${lvalue} IS NOT NULL`);
    }
  }

  private paramFor (val: unknown): SqlParam {
    if (val === undefined) return null;
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'boolean') return val ? 1 : 0;
    return val as SqlParam;
  }

  // ---- Defaults injection ----

  private addImplicitFilters (query: Query): Query {
    const out = Object.assign({}, query);
    if (this.hasDeletedCol && out.deleted === undefined) out.deleted = null;
    if (this.hasHeadIdCol && out.headId === undefined) out.headId = null;
    return out;
  }

  // ---- CRUD ----

  /**
   * Drop fields named in `options.projection` (any falsy value = exclude;
   * truthy entries are ignored, there is no inclusion projection here).
   * Mirrors PG's `applyExclusions` for the `{ calls: 0, deleted: 0 }`
   * pattern api-server and cmc use to strip internal counters from accesses
   * before exposing them in the API response.
   */
  private applyProjection (items: Array<TItem | null>, options: Options): Array<TItem | null> {
    const projection = options?.projection;
    if (!projection || Object.keys(projection).length === 0) return items;
    const excludeProps = Object.entries(projection)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (excludeProps.length === 0) return items;
    for (const item of items) {
      if (item == null) continue;
      for (const prop of excludeProps) delete (item as SqliteStoredItem)[prop];
    }
    return items;
  }

  find (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<Array<TItem | null>>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const q = this.addImplicitFilters(query || {});
      const { sql: where, params } = this.buildWhere(q, udb.userId);
      const orderBy = this.buildOrderBy(options);
      const { clause: lim } = this.buildLimitOffset(options);
      const sql = `SELECT * FROM ${this.tableName} ${where} ${orderBy}${lim}`.trim();
      const rows = udb.db.prepare<DbRow>(sql).all(...params);
      callback(null, this.applyProjection(this.rowsToItems(rows, udb.userId), options));
    });
  }

  findIncludingDeletionsAndVersions (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<Array<TItem | null>>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
      const orderBy = this.buildOrderBy(options);
      const { clause: lim } = this.buildLimitOffset(options);
      const sql = `SELECT * FROM ${this.tableName} ${where} ${orderBy}${lim}`.trim();
      const rows = udb.db.prepare<DbRow>(sql).all(...params);
      callback(null, this.applyProjection(this.rowsToItems(rows, udb.userId), options));
    });
  }

  findOne (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<TItem | null>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const q = this.addImplicitFilters(query || {});
      const { sql: where, params } = this.buildWhere(q, udb.userId);
      const sql = `SELECT * FROM ${this.tableName} ${where} LIMIT 1`.trim();
      const row = udb.db.prepare<DbRow>(sql).get(...params);
      if (!row) return callback(null, null);
      const item = this.rowToItem(row, udb.userId);
      const arr = this.applyProjection([item], options);
      callback(null, arr[0]);
    });
  }

  findDeletion (userOrUserId: UserOrId, query: Query, _options: Options, callback: Callback<TItem | null>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const q = Object.assign({}, query || {}, { deleted: { $ne: null } });
      const { sql: where, params } = this.buildWhere(q, udb.userId);
      const sql = `SELECT * FROM ${this.tableName} ${where} LIMIT 1`.trim();
      const row = udb.db.prepare<DbRow>(sql).get(...params);
      callback(null, row ? this.rowToItem(row, udb.userId) : null);
    });
  }

  findDeletions (userOrUserId: UserOrId, deletedSince: number, options: Options, callback: Callback<Array<TItem | null>>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const q: Query = { deleted: { $gt: deletedSince } };
      if (this.hasHeadIdCol) q.headId = null;
      const { sql: where, params } = this.buildWhere(q, udb.userId);
      const orderBy = this.buildOrderBy(options);
      const { clause: lim } = this.buildLimitOffset(options);
      const sql = `SELECT * FROM ${this.tableName} ${where} ${orderBy}${lim}`.trim();
      const rows = udb.db.prepare<DbRow>(sql).all(...params);
      callback(null, this.rowsToItems(rows, udb.userId));
    });
  }

  insertOne (userOrUserId: UserOrId, item: Partial<TItem>, callback: Callback<TItem | null>): void {
    const duplicateAwareCallback: Callback<TItem | null> = (err, result) => {
      if (err != null) decorateSQLiteDuplicateError(err);
      callback(err, result);
    };
    this._userDbAndWrite(userOrUserId, duplicateAwareCallback, (udb) => this._insertOneSync(udb, item));
  }

  protected _insertOneSync (udb: UserDb, item: Partial<TItem>): TItem | null {
    const prepared = this.applyDefaults(item);
    const { id, head_id: headId, deleted, data } = this.itemToRow(prepared, udb.userId);
    const cols: string[] = ['id'];
    const placeholders: string[] = ['?'];
    const vals: SqlParam[] = [id];
    if (this.hasHeadIdCol) { cols.push('head_id'); placeholders.push('?'); vals.push(headId); }
    if (this.hasDeletedCol) { cols.push('deleted'); placeholders.push('?'); vals.push(deleted); }
    cols.push('data'); placeholders.push('?'); vals.push(data);

    udb.db.prepare(`INSERT INTO ${this.tableName} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`)
      .run(...vals);

    const row = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} WHERE id = ?`).get(id);
    return this.rowToItem(row, udb.userId);
  }

  // The read-modify-write methods below run under BEGIN IMMEDIATE: the write
  // lock is held from the read to the write, so another process (API worker)
  // cannot write the same row in between and have its update lost. A busy lock
  // is retried by `_userDbAndWrite`, which re-runs the whole read-modify-write.
  findOneAndUpdate (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<TItem | null>): void {
    this._userDbAndWrite(userOrUserId, callback, (udb) =>
      udb.db.transaction(() => this._findOneAndUpdateSync(udb, query, updatedData)).immediate());
  }

  /** Synchronous core of `findOneAndUpdate`, taking an already-acquired `udb`
   *  so a subclass can compose it with other statements inside ONE
   *  `udb.db.transaction`. See the class note on the `_<method>Sync` variants. */
  protected _findOneAndUpdateSync (udb: UserDb, query: Query, updatedData: UpdateData): TItem | null {
    const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
    const row = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} ${where} LIMIT 1`).get(...params);
    if (!row) return null;
    const merged = this.applyUpdateToItem(this.rowToItem(row, udb.userId), updatedData);
    this._writeMerged(udb, row.id, merged);
    const updated = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} WHERE id = ?`).get(row.id);
    return this.rowToItem(updated, udb.userId);
  }

  updateOne (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<TItem | null>): void {
    this.findOneAndUpdate(userOrUserId, query, updatedData, callback);
  }

  updateMany (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<{ modifiedCount: number }>): void {
    this._userDbAndWrite(userOrUserId, callback, (udb) =>
      udb.db.transaction(() => this._updateManySync(udb, query, updatedData)).immediate());
  }

  /**
   * One `UPDATE ... SET data = json_set(...) WHERE <query> AND <guards>`: a
   * single statement runs under SQLite's write lock, so concurrent writers from
   * other processes serialize on it (a busy writer is retried by
   * `_userDbAndWrite`) and each re-evaluates the guards on the current row.
   * Unlike `findOneAndUpdate`, there is no read-then-write window.
   */
  compareAndSetJson (userOrUserId: UserOrId, query: Query, guards: JsonGuard[], sets: JsonSet[], callback: Callback<boolean>): void {
    // The `data` column holds the whole item (minus the indexed columns), so an
    // item path maps to a JSON path in it. Segments are pre-validated, so the
    // quoted literal needs no escaping.
    const jsonPathSql = (path: string[]): string => {
      if (isColColumn(path[0])) throw new Error(`compareAndSetJson: "${path[0]}" is not a JSON field`);
      return `'$.${path.map((s) => `"${s}"`).join('.')}'`;
    };
    let sql: string;
    let params: SqlParam[];
    try {
      assertCompareAndSet(guards, sets);
      const setArgs: string[] = [];
      const setParams: SqlParam[] = [];
      for (const s of sets) {
        setArgs.push(`${jsonPathSql(s.path)}, json(?)`);
        setParams.push(JSON.stringify(s.value));
      }
      // A top-level field that is absent or null counts as an empty object
      // (as a NULL column does on PostgreSQL): a 2-segment set starts it.
      let base = 'data';
      const tops = new Set(sets.filter((s) => s.path.length === 2).map((s) => s.path[0]));
      for (const top of tops) {
        const p = jsonPathSql([top]);
        base = `(CASE WHEN json_type(${base}, ${p}) = 'object' THEN ${base} ELSE json_set(${base}, ${p}, json('{}')) END)`;
      }
      const { sql: where, params: whereParams } = this.buildWhere(query || {}, this.getUserIdFromUserOrUserId(userOrUserId));
      const conds: string[] = [where || 'WHERE 1'];
      const guardParams: SqlParam[] = [];
      for (const g of guards) {
        const p = jsonPathSql(g.path);
        if (g.eq !== undefined) {
          conds.push(`CAST(json_extract(data, ${p}) AS TEXT) = ?`);
          guardParams.push(String(g.eq));
        } else if (g.lt !== undefined) {
          conds.push(`(CASE WHEN json_type(data, ${p}) IN ('integer', 'real') THEN json_extract(data, ${p}) < ? ELSE 0 END)`);
          guardParams.push(g.lt);
        } else {
          conds.push(`(json_type(data, ${p}) IS NULL OR json_type(data, ${p}) = 'null')`);
        }
      }
      // Same contract as the PostgreSQL engine: a set's parent must already be
      // an object (or, for a top-level field, be absent or null), so `true`
      // always means written.
      for (const s of sets) {
        const parent = jsonPathSql(s.path.slice(0, -1));
        conds.push(s.path.length === 2
          ? `COALESCE(json_type(data, ${parent}), 'null') IN ('object', 'null')`
          : `json_type(data, ${parent}) = 'object'`);
      }
      sql = `UPDATE ${this.tableName} SET data = json_set(${base}, ${setArgs.join(', ')}) ${conds.join(' AND ')}`;
      params = [...setParams, ...whereParams, ...guardParams];
    } catch (err) {
      return callback(err as Error);
    }
    this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.prepare(sql).run(...params).changes === 1);
  }

  /** Synchronous core of `updateMany`. See `_findOneAndUpdateSync`. */
  protected _updateManySync (udb: UserDb, query: Query, updatedData: UpdateData): { modifiedCount: number } {
    const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
    const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} ${where}`).all(...params);
    let modified = 0;
    for (const r of rows) {
      const merged = this.applyUpdateToItem(this.rowToItem(r, udb.userId), updatedData);
      this._writeMerged(udb, r.id, merged);
      modified++;
    }
    return { modifiedCount: modified };
  }

  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void {
    const now = require('unix-timestamp').now();
    this.updateMany(userOrUserId, query, { $set: { deleted: now } }, callback);
  }

  removeOne (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    this._userDbAndWrite(userOrUserId, callback, (udb) => {
      const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
      const row = udb.db.prepare<DbRow>(`SELECT id FROM ${this.tableName} ${where} LIMIT 1`).get(...params);
      if (!row) return 0;
      udb.db.prepare(`DELETE FROM ${this.tableName} WHERE id = ?`).run(row.id);
      return 1;
    });
  }

  removeMany (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    this._userDbAndWrite(userOrUserId, callback, (udb) => {
      const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
      const res = udb.db.prepare(`DELETE FROM ${this.tableName} ${where}`).run(...params);
      return res.changes;
    });
  }

  removeAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeMany(userOrUserId, {}, callback);
  }

  count (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const q = this.addImplicitFilters(query || {});
      const { sql: where, params } = this.buildWhere(q, udb.userId);
      const row = udb.db.prepare<DbRow>(`SELECT COUNT(*) AS cnt FROM ${this.tableName} ${where}`).get(...params);
      callback(null, row?.cnt ?? 0);
    });
  }

  /** Bytes of a JSON field (its stored text) of the live items, against `cap`. */
  async fieldSizes (userOrUserId: UserOrId, field: string, cap: number): Promise<SizeFigure> {
    return await this._figureOf(userOrUserId, 'length(CAST(json_extract(data, ?) AS BLOB))', '$.' + field, cap);
  }

  /** How many live items have the integer SQL expression `measure` (of the JSON path `path`) above `cap`, and its largest value. */
  protected _figureOf (userOrUserId: UserOrId, measure: string, path: string, cap: number): Promise<SizeFigure> {
    return new Promise((resolve, reject) => {
      const callback = (err: Error | null, figure?: SizeFigure) => { if (err != null) reject(err); else resolve(figure!); };
      this._userDbAnd(userOrUserId, callback, (udb) => {
        const { sql: where, params } = this.buildWhere(this.addImplicitFilters({}), udb.userId);
        const row = udb.db.prepare<{ n_over: number; n_max: number }>(
          `SELECT COALESCE(SUM(size > ?), 0) AS n_over, COALESCE(MAX(size), 0) AS n_max FROM (SELECT ${measure} AS size FROM ${this.tableName} ${where})`)
          .get(cap, path, ...params);
        callback(null, { over: row?.n_over ?? 0, max: row?.n_max ?? 0 });
      });
    });
  }

  countAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const row = udb.db.prepare<DbRow>(`SELECT COUNT(*) AS cnt FROM ${this.tableName}`).get();
      callback(null, row?.cnt ?? 0);
    });
  }

  async * iterateAll (): AsyncGenerator<TItem | null> {
    const { getUsersLocalIndex } = require('storage');
    const idx = await getUsersLocalIndex();
    const map = await idx.getAllByUsername();
    for (const userId of Object.values(map) as string[]) {
      const udb: UserDb & { ensureTable: (name: string | null, opts: { withDeleted: boolean, withHeadId: boolean }) => Promise<void> } = await UserBaseStorageDb.forUser(userId);
      await udb.ensureTable(this.tableName, { withDeleted: this.hasDeletedCol, withHeadId: this.hasHeadIdCol });
      const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName}`).all();
      for (const row of rows) {
        yield this.rowToItem(row, udb.userId);
      }
    }
  }

  // ---- Migration ----

  exportAll (userOrUserId: UserOrId, callback: Callback<Array<TItem | null>>): void {
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName}`).all();
      callback(null, this.rowsToItems(rows, udb.userId));
    });
  }

  /**
   * A restore (and the test fixtures' `insertMany`): every item in one write
   * transaction. A restore targets an empty account, so an id already stored
   * (or repeated in `items`) refuses the whole batch, nothing written, with
   * the duplicate error shape `insertOne` gives (as on PostgreSQL).
   */
  importAll (userOrUserId: UserOrId, items: Array<Partial<TItem>>, callback: Callback<void>): void {
    if (!items || items.length === 0) return callback(null);
    const duplicateAwareCallback: Callback<void> = (err, result) => {
      if (err != null) decorateSQLiteDuplicateError(err);
      callback(err, result);
    };
    this._userDbAndWrite(userOrUserId, duplicateAwareCallback, (udb) => {
      udb.db.transaction(() => this._importAllSync(udb, items)).immediate();
      return undefined;
    });
  }

  /** Synchronous core of `importAll`, inside the caller's write transaction. */
  protected _importAllSync (udb: UserDb, items: Array<Partial<TItem>>): void {
    const cols: string[] = ['id'];
    const placeholders: string[] = ['?'];
    if (this.hasHeadIdCol) { cols.push('head_id'); placeholders.push('?'); }
    if (this.hasDeletedCol) { cols.push('deleted'); placeholders.push('?'); }
    cols.push('data'); placeholders.push('?');
    const stmt = udb.db.prepare(`INSERT INTO ${this.tableName} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`);
    for (const it of items) {
      const row = this.itemToRow(this.applyDefaults(it), udb.userId);
      const vals: SqlParam[] = [row.id];
      if (this.hasHeadIdCol) vals.push(row.head_id);
      if (this.hasDeletedCol) vals.push(row.deleted);
      vals.push(row.data);
      stmt.run(...vals);
    }
  }

  clearAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  // ---- Update merging ----

  protected applyUpdateToItem (item: SqliteStoredItem | null, updatedData: UpdateData): SqliteStoredItem {
    assertKnownUpdateOperators(updatedData);
    const merged: SqliteStoredItem = Object.assign({}, item);
    const $set: Record<string, unknown> = updatedData.$set || {};
    const $unset: Record<string, unknown> = updatedData.$unset || {};
    const $inc: Record<string, unknown> = updatedData.$inc || {};
    const $min: Record<string, unknown> = updatedData.$min || {};
    const $max: Record<string, unknown> = updatedData.$max || {};

    for (const [k, v] of Object.entries(updatedData)) {
      if (!k.startsWith('$')) {
        $set[k] = v;
      }
    }

    // Object form: `{data: {keyOne: 'v', keyTwo: null}}` merges ONE level into
    // the existing field (null removes an entry) rather than replacing it
    // wholesale. Sub-keys are literal and may contain dots. See the shared
    // update-path contract in interfaces/_shared/updatePath.ts.
    // A missing or non-object field counts as `{}`, matching the other engine,
    // so a null sub-value never stores a literal null.
    for (const [k, v] of Object.entries($set)) {
      if (v == null || typeof v !== 'object' || Array.isArray(v)) continue;
      if (COL_SET.has(k)) continue; // indexed col: value is the column value, not a nested map
      const existing = merged[k];
      const base = (existing != null && typeof existing === 'object' && !Array.isArray(existing))
        ? (existing as Record<string, unknown>)
        : {};
      // No prototype: sub-keys are client-chosen (a `__proto__` entry stays an entry)
      const mergedField: Record<string, unknown> = Object.assign(Object.create(null), base);
      for (const [subKey, subVal] of Object.entries(v as Record<string, unknown>)) {
        if (subVal === null) delete mergedField[subKey];
        else mergedField[subKey] = subVal;
      }
      $set[k] = mergedField;
    }

    for (const [k, v] of Object.entries($set)) {
      this.setNested(merged, k, v);
    }
    for (const k of Object.keys($unset)) {
      this.unsetNested(merged, k);
    }
    // $inc/$min/$max operand values are numeric by the mongo update contract.
    for (const [k, v] of Object.entries($inc) as Array<[string, number]>) {
      const cur = this.getNested(merged, k);
      this.setNested(merged, k, (typeof cur === 'number' ? cur : 0) + v);
    }
    for (const [k, v] of Object.entries($min) as Array<[string, number]>) {
      const cur = this.getNested(merged, k);
      this.setNested(merged, k, cur == null ? v : Math.min(cur as number, v));
    }
    for (const [k, v] of Object.entries($max) as Array<[string, number]>) {
      const cur = this.getNested(merged, k);
      this.setNested(merged, k, cur == null ? v : Math.max(cur as number, v));
    }

    return merged;
  }

  // The three helpers below implement the shared update-path contract
  // (interfaces/_shared/updatePath.ts): a bare key addresses the field itself,
  // `<field>.<entry>` addresses exactly one entry inside it, and anything
  // deeper is refused by splitUpdatePath rather than silently interpreted.

  private setNested (obj: Record<string, unknown>, path: string, val: unknown): void {
    const { field, entry } = splitUpdatePath(path);
    if (entry == null) { obj[field] = val; return; }
    const current = obj[field];
    if (current == null || typeof current !== 'object' || Array.isArray(current)) obj[field] = {};
    (obj[field] as Record<string, unknown>)[entry] = val;
  }

  private unsetNested (obj: Record<string, unknown>, path: string): void {
    const { field, entry } = splitUpdatePath(path);
    if (entry == null) { delete obj[field]; return; }
    const current = obj[field];
    if (current == null || typeof current !== 'object' || Array.isArray(current)) return;
    delete (current as Record<string, unknown>)[entry];
  }

  private getNested (obj: Record<string, unknown>, path: string): unknown {
    const { field, entry } = splitUpdatePath(path);
    if (entry == null) return obj[field];
    const current = obj[field];
    if (current == null || typeof current !== 'object') return undefined;
    return (current as Record<string, unknown>)[entry];
  }

  protected _writeMerged (udb: UserDb, id: string, merged: SqliteStoredItem): void {
    const row = this.itemToRow(Object.assign({}, merged, { id }), udb.userId);
    const cols: string[] = [];
    const vals: SqlParam[] = [];
    if (this.hasHeadIdCol) { cols.push('head_id = ?'); vals.push(row.head_id); }
    if (this.hasDeletedCol) { cols.push('deleted = ?'); vals.push(row.deleted); }
    cols.push('data = ?'); vals.push(row.data);
    vals.push(id);
    udb.db.prepare(`UPDATE ${this.tableName} SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
  }

  // ---- Order/limit ----

  buildOrderBy (options: Options): string {
    const sort = options?.sort;
    if (sort && Object.keys(sort).length > 0) {
      const parts = Object.entries(sort).map(([k, v]) => {
        const lv = isColColumn(k) ? colSql(k) : `json_extract(data, '$.${k}')`;
        return `${lv} ${v === -1 ? 'DESC' : 'ASC'}`;
      });
      return 'ORDER BY ' + parts.join(', ');
    }
    if (this.defaultSort) return 'ORDER BY ' + this.defaultSort;
    return '';
  }

  buildLimitOffset (options: Options): { clause: string } {
    let clause = '';
    if (options?.limit) clause += ` LIMIT ${Number(options.limit)}`;
    if (options?.skip) {
      if (!options?.limit) clause += ' LIMIT -1';
      clause += ` OFFSET ${Number(options.skip)}`;
    }
    return { clause };
  }

  // ---- Test/extra helpers ----

  findAll (userOrUserId: UserOrId, options: Options, callback: Callback<Array<TItem | null>>): void {
    // Mirror PG's findAll: do NOT apply implicit filters (deleted=null,
    // headId=null), so the result includes deleted + versioned rows.
    // Used by test fixtures (`accesses-app.test.js` etc.) to assert on
    // deletion-tombstone state after a soft-delete.
    this.findIncludingDeletionsAndVersions(userOrUserId, {}, options, callback);
  }

  insertMany (userOrUserId: UserOrId, items: Array<Partial<TItem>>, callback: Callback<void>): void {
    this.importAll(userOrUserId, items, callback);
  }

  dropCollection (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  dropCollectionFully (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  listIndexes (_userOrUserId: UserOrId, _options: unknown, callback: Callback<Array<TItem | null>>): void {
    callback(null, []);
  }

  /** `updateIfNeededCallback` only ever receives non-null items: null rows
   *  are skipped before it is invoked (mirrors the PG base). */
  findAndUpdateIfNeeded (userOrUserId: UserOrId, query: Query, options: Options, updateIfNeededCallback: (item: TItem) => UpdateData | null, callback: Callback<{ count: number }>): void {
    this._userDbAndWrite(userOrUserId, callback, (udb) =>
      udb.db.transaction(() => this._findAndUpdateIfNeededSync(udb, query, options, updateIfNeededCallback)).immediate());
  }

  /** Synchronous core of `findAndUpdateIfNeeded`. See `_findOneAndUpdateSync`. */
  protected _findAndUpdateIfNeededSync (udb: UserDb, query: Query, options: Options, updateIfNeededCallback: (item: TItem) => UpdateData | null): { count: number } {
    const { sql: where, params } = this.buildWhere(query || {}, udb.userId);
    const orderBy = this.buildOrderBy(options);
    const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} ${where} ${orderBy}`.trim()).all(...params);
    let updates = 0;
    for (const r of rows) {
      const item = this.rowToItem(r, udb.userId);
      if (item == null) continue;
      const updateQuery = updateIfNeededCallback(item);
      if (updateQuery == null) continue;
      const merged = this.applyUpdateToItem(item, updateQuery);
      this._writeMerged(udb, r.id, merged);
      updates++;
    }
    return { count: updates };
  }

  // ---- Async / write plumbing ----

  protected _userDbAnd<T> (userOrUserId: UserOrId, callback: Callback<T>, fn: (udb: UserDb) => void): void {
    this.userDb(userOrUserId)
      .then((udb) => {
        try { fn(udb); } catch (err) { callback(err as Error); }
      })
      .catch(callback);
  }

  protected _userDbAndWrite<T> (userOrUserId: UserOrId, callback: Callback<T>, fn: (udb: UserDb) => T): void {
    this.userDb(userOrUserId)
      .then(async (udb) => {
        try {
          let result: T | undefined;
          await concurrentSafeWrite.execute(() => { result = fn(udb); });
          callback(null, result);
        } catch (err) { callback(err as Error); }
      })
      .catch(callback);
  }
}

export { BaseStorageSQLite, decorateSQLiteDuplicateError };
export type { DbRow, UserFileDb };
