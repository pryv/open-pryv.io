/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, StoredItem, Query, UpdateData, QueryOp, FindOptions, SizeFigure } from '../../../../interfaces/_shared/types.ts';
import type { UserStorage } from '../../../../interfaces/baseStorage/UserStorage.ts';
import type { JsonGuard, JsonSet } from '../../../../interfaces/_shared/jsonPath.ts';
const require = createRequire(import.meta.url);

const { DatabasePG } = require('../DatabasePG.ts');
const { splitUpdatePath } = require('../../../../interfaces/_shared/updatePath.ts');
const { assertCompareAndSet } = require('../../../../interfaces/_shared/jsonPath.ts');
const { checkedColumn } = require('../columnNames.ts');

// ---- Precise document-store types (untyped-document ↔ typed-SQL boundary) ----

/** A row read back from a PG table (snake_case columns, arbitrary per table). */
type PgRow = Record<string, unknown>;
type PGResult = { rows: PgRow[], rowCount: number };
/** The query slice of DatabasePG this base relies on. Params are forwarded
 *  opaquely to node-pg, which does its own value serialization. */
type PgDbLike = { query: (sql: string, params?: unknown[]) => Promise<PGResult> };

// StoredItem / Query / UpdateData / QueryOp / FindOptions are the
// shared document-store boundary types from interfaces/_shared/types.ts.
type Options = FindOptions;

/**
 * Column-name mapping: camelCase JS property → snake_case PG column.
 */
const DEFAULT_COLUMN_MAP: Record<string, string> = {
  parentId: 'parent_id',
  clientData: 'client_data',
  singleActivity: 'single_activity',
  headId: 'head_id',
  endTime: 'end_time',
  createdBy: 'created_by',
  createdBySerial: 'created_by_serial',
  modifiedBy: 'modified_by',
  modifiedBySerial: 'modified_by_serial',
  accessId: 'access_id',
  deviceName: 'device_name',
  runCount: 'run_count',
  failCount: 'fail_count',
  lastRun: 'last_run',
  currentRetries: 'current_retries',
  maxRetries: 'max_retries',
  minIntervalMs: 'min_interval_ms',
  accessToken: 'access_token',
  streamId: 'stream_id',
  profileId: 'profile_id',
  integrityBatchCode: 'integrity_batch_code',
  lastUsed: 'last_used',
  lastLogin: 'last_login',
  streamIds: 'stream_ids'
};

/**
 * Columns where null is meaningful and kept on the item (API-facing nullable
 * fields). Every PG column exists with a null default, so on any other column
 * null means "not set" and the property is left out of the item.
 */
const NULLABLE_COLUMNS = new Set([
  'trashed', 'parent_id', 'description', 'end_time',
  'head_id', 'deleted'
]);

/**
 * Columns stored as JSONB in PG and needing JSON.stringify on write / parse on read.
 */
const DEFAULT_JSONB_COLUMNS = new Set([
  'client_data', 'content', 'attachments', 'permissions',
  'last_run', 'runs', 'data', 'calls', 'tags', 'stream_ids'
]);

/**
 * Base class for PostgreSQL user-scoped storage: the callback-based
 * `UserStorage` contract (interfaces/baseStorage/UserStorage.ts), the same one
 * the SQLite engine implements, so StorageLayer consumers see one interface.
 *
 * Generic over the stored item shape `T`, mirroring the
 * `UserStorage<T>` contract: collection subclasses bind `T` (e.g.
 * `extends BaseStoragePG<StoredAccess>`) so the CRUD callbacks carry the
 * collection's item type. The runtime truth backing this: every read path
 * dispatches through `this.rowToItem` (overridden per collection), so
 * results genuinely are `T`.
 *
 * Subclasses must set:
 *   this.tableName:     PG table name
 *   this.columnMap:     (optional) additional camelCase→snake_case overrides
 *   this.jsonbColumns:  (optional) additional Set of snake_case JSONB column names
 *   this.idField:       (optional) if the public 'id' maps to a different column (e.g. 'stream_id')
 *   this.defaultSort:   (optional) default ORDER BY clause
 *   this.hasDeletedCol: (optional, default true) whether table has a `deleted` column
 *   this.hasHeadIdCol:  (optional, default false) whether table has a `head_id` column
 *
 * Transaction support: the write/read helpers used inside a transaction come in
 * `_<method>On(queryable, …)` variants that take the query-executor explicitly.
 * The public method delegates with `this.db` (the pool); a subclass running a
 * multi-statement operation inside `DatabasePG.withTransaction` MUST call the
 * `_<method>On` variants with the transaction client instead: a statement
 * issued via `this.db` (the pool) inside a transaction runs on a different
 * connection, escaping the transaction AND self-deadlocking on its row lock.
 */
class BaseStoragePG<T extends StoredItem = StoredItem> implements UserStorage<T> {
  db: PgDbLike;
  tableName: string | null;
  columnMap: Record<string, string>;
  jsonbColumns: Set<string>;
  idField: string;
  defaultSort: string | null;
  hasDeletedCol: boolean;
  hasHeadIdCol: boolean;

  constructor (db: PgDbLike) {
    this.db = db;
    this.tableName = null;
    this.columnMap = {};
    this.jsonbColumns = new Set();
    this.idField = 'id';
    this.defaultSort = null;
    this.hasDeletedCol = true;
    this.hasHeadIdCol = false;
  }

  getUserIdFromUserOrUserId (userOrUserId: UserOrId): string {
    if (typeof userOrUserId === 'string') return userOrUserId;
    return userOrUserId.id;
  }

  getCollectionInfo (userOrUserId: UserOrId): { name: string | null, useUserId: string } {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    return { name: this.tableName, useUserId: userId };
  }

  // ---- Column mapping helpers ----

  toCol (prop: string): string {
    if (prop === 'id' || prop === '_id') return this.idField;
    return this.columnMap[prop] || DEFAULT_COLUMN_MAP[prop] || prop;
  }

  fromCol (col: string): string {
    if (col === this.idField && this.idField !== 'id') return 'id';
    for (const [k, v] of Object.entries(this.columnMap)) {
      if (v === col) return k;
    }
    for (const [k, v] of Object.entries(DEFAULT_COLUMN_MAP)) {
      if (v === col) return k;
    }
    return col;
  }

  isJsonbCol (snakeCol: string): boolean {
    return DEFAULT_JSONB_COLUMNS.has(snakeCol) || this.jsonbColumns.has(snakeCol);
  }

  toPGValue (snakeCol: string, value: unknown): unknown {
    if (value === undefined) return null;
    if (this.isJsonbCol(snakeCol) && value != null) {
      return JSON.stringify(value);
    }
    return value;
  }

  rowToItem (row: PgRow): T | null {
    if (!row) return null;
    const item: StoredItem = {};
    for (const [col, val] of Object.entries(row)) {
      if (col === 'user_id') continue;
      if (val === null && !NULLABLE_COLUMNS.has(col)) continue;
      const prop = this.fromCol(col);
      item[prop] = val;
    }
    if (this.hasDeletedCol && item.deleted == null) {
      delete item.deleted;
    }
    // The single document↔row boundary cast: rows of this collection's
    // table are `T` by construction (subclass overrides refine further).
    return item as T;
  }

  rowsToItems (rows: PgRow[]): Array<T | null> {
    return rows.map((r) => this.rowToItem(r));
  }

  // ---- Query building helpers ----

  buildWhere (userId: string, query: Query, startIdx: number = 1): { text: string, params: unknown[], nextIdx: number } {
    const conditions: string[] = [`user_id = $${startIdx}`];
    const params: unknown[] = [userId];
    let idx = startIdx + 1;

    for (const [prop, val] of Object.entries(query)) {
      if (prop === '$or') {
        const orParts: string[] = [];
        for (const clause of val as Array<Record<string, unknown>>) {
          const sub: string[] = [];
          for (const [k, v] of Object.entries(clause)) {
            const col = this.toCol(k);
            if (v === null) {
              sub.push(`${col} IS NULL`);
            } else {
              sub.push(`${col} = $${idx}`);
              params.push(this.toPGValue(col, v));
              idx++;
            }
          }
          orParts.push('(' + sub.join(' AND ') + ')');
        }
        conditions.push('(' + orParts.join(' OR ') + ')');
        continue;
      }

      const col = this.toCol(prop);

      if (val === null) {
        conditions.push(`${col} IS NULL`);
      } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        // Operator conditions ($eq, $gt, $gte, $lt, $lte, $ne, $in, $type)
        const op = val as QueryOp;
        if (op.$eq !== undefined) {
          if (op.$eq === null) {
            conditions.push(`${col} IS NULL`);
          } else {
            conditions.push(`${col} = $${idx}`);
            params.push(this.toPGValue(col, op.$eq));
            idx++;
          }
        }
        if (op.$gt !== undefined) {
          conditions.push(`${col} > $${idx}`);
          params.push(op.$gt);
          idx++;
        }
        if (op.$gte !== undefined) {
          conditions.push(`${col} >= $${idx}`);
          params.push(op.$gte);
          idx++;
        }
        if (op.$lt !== undefined) {
          conditions.push(`${col} < $${idx}`);
          params.push(op.$lt);
          idx++;
        }
        if (op.$lte !== undefined) {
          conditions.push(`${col} <= $${idx}`);
          params.push(op.$lte);
          idx++;
        }
        if (op.$ne !== undefined) {
          if (op.$ne === null) {
            conditions.push(`${col} IS NOT NULL`);
          } else {
            conditions.push(`${col} != $${idx}`);
            params.push(op.$ne);
            idx++;
          }
        }
        if (op.$in !== undefined && op.$in.length === 0) {
          // `IN ()` is a syntax error here: an empty list matches nothing.
          conditions.push('FALSE');
        } else if (op.$in !== undefined) {
          const placeholders = op.$in.map(() => `$${idx++}`);
          conditions.push(`${col} IN (${placeholders.join(', ')})`);
          params.push(...op.$in);
        }
        if (op.$type !== undefined) {
          // $type: 'number' means IS NOT NULL (for numeric fields)
          // $type: 'null' means IS NULL
          if (op.$type === 'number') {
            conditions.push(`${col} IS NOT NULL`);
          } else if (op.$type === 'null') {
            conditions.push(`${col} IS NULL`);
          }
        }
      } else {
        conditions.push(`${col} = $${idx}`);
        params.push(this.toPGValue(col, val));
        idx++;
      }
    }

    return {
      text: 'WHERE ' + conditions.join(' AND '),
      params,
      nextIdx: idx
    };
  }

  buildOrderBy (options: Options): string {
    const sort = options?.sort;
    if (sort && Object.keys(sort).length > 0) {
      const parts = Object.entries(sort).map(([k, v]) => {
        return `${this.toCol(k)} ${v === -1 ? 'DESC' : 'ASC'}`;
      });
      return 'ORDER BY ' + parts.join(', ');
    }
    if (this.defaultSort) return 'ORDER BY ' + this.defaultSort;
    return '';
  }

  buildLimitOffset (options: Options, params: unknown[], nextIdx: number): { clause: string, nextIdx: number } {
    let clause = '';
    if (options?.limit) {
      clause += ` LIMIT $${nextIdx}`;
      params.push(options.limit);
      nextIdx++;
    }
    if (options?.skip) {
      clause += ` OFFSET $${nextIdx}`;
      params.push(options.skip);
      nextIdx++;
    }
    return { clause, nextIdx };
  }

  buildSelect (options: Options): { select: string, excludeProps: string[] } {
    if (options?.projection && Object.keys(options.projection).length > 0) {
      const entries = Object.entries(options.projection);
      const isNegative = entries.every(([, v]) => !v);
      if (isNegative) {
        const excludeProps = entries.map(([k]) => k);
        return { select: '*', excludeProps };
      }
      const cols = ['user_id'];
      for (const [k, v] of entries) {
        if (v) cols.push(this.toCol(k));
      }
      return { select: cols.join(', '), excludeProps: [] };
    }
    return { select: '*', excludeProps: [] };
  }

  applyExclusions (items: Array<T | null>, excludeProps: string[]): Array<T | null> {
    if (!excludeProps || excludeProps.length === 0) return items;
    for (const item of items) {
      if (item == null) continue;
      for (const prop of excludeProps) {
        delete (item as StoredItem)[prop];
      }
    }
    return items;
  }

  // ---- Core CRUD methods (callback-based) ----

  find (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<Array<T | null>>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    if (this.hasDeletedCol) query.deleted = null;
    if (this.hasHeadIdCol) query.headId = null;
    this._findInternal(userId, query, options, callback);
  }

  findIncludingDeletionsAndVersions (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<Array<T | null>>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    this._findInternal(userId, query, options, callback);
  }

  _findInternal (userId: string, query: Query, options: Options, callback: Callback<Array<T | null>>): void {
    const { select, excludeProps } = this.buildSelect(options);
    const where = this.buildWhere(userId, query);
    const orderBy = this.buildOrderBy(options);
    const { clause: limitOffset } = this.buildLimitOffset(options, where.params, where.nextIdx);

    const sql = `SELECT ${select} FROM ${this.tableName} ${where.text} ${orderBy}${limitOffset}`;
    this.db.query(sql, where.params)
      .then((res: PGResult) => callback(null, this.applyExclusions(this.rowsToItems(res.rows), excludeProps)))
      .catch(callback);
  }

  findOne (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<T | null>): void {
    this._findOneOn(this.db, userOrUserId, query, options, callback);
  }

  /** Transaction-aware variant: runs the SELECT via the supplied `queryable`
   *  (the pool via `this.db`, or a `withTransaction` client). See the class
   *  note on the `_<method>On` variants. */
  _findOneOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<T | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    if (this.hasDeletedCol) query.deleted = null;
    if (this.hasHeadIdCol) query.headId = null;

    const { select, excludeProps } = this.buildSelect(options);
    const where = this.buildWhere(userId, query);

    const sql = `SELECT ${select} FROM ${this.tableName} ${where.text} LIMIT 1`;
    queryable.query(sql, where.params)
      .then((res: PGResult) => {
        if (res.rows.length === 0) return callback(null, null);
        const item = this.rowToItem(res.rows[0]);
        this.applyExclusions([item], excludeProps);
        callback(null, item);
      })
      .catch(callback);
  }

  findDeletion (userOrUserId: UserOrId, query: Query, options: Options, callback: Callback<T | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    query.deleted = { $ne: null };

    const { select, excludeProps } = this.buildSelect(options);
    const where = this.buildWhere(userId, query);

    const sql = `SELECT ${select} FROM ${this.tableName} ${where.text} LIMIT 1`;
    this.db.query(sql, where.params)
      .then((res: PGResult) => {
        if (res.rows.length === 0) return callback(null, null);
        const item = this.rowToItem(res.rows[0]);
        this.applyExclusions([item], excludeProps);
        callback(null, item);
      })
      .catch(callback);
  }

  findDeletions (userOrUserId: UserOrId, deletedSince: number, options: Options, callback: Callback<Array<T | null>>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const query: Query = { deleted: { $gt: deletedSince } };
    if (this.hasHeadIdCol) query.headId = null;
    this._findInternal(userId, query, options, callback);
  }

  insertOne (userOrUserId: UserOrId, item: Partial<T>, callback: Callback<T | null>): void {
    this._insertOneOn(this.db, userOrUserId, item, callback);
  }

  /** Transaction-aware variant: runs the INSERT via the supplied `queryable`.
   *  See the class note on the `_<method>On` variants. */
  _insertOneOn (queryable: PgDbLike, userOrUserId: UserOrId, item: Partial<T>, callback: Callback<T | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    item = this.toStorageItem(userId, this.applyDefaults(item));

    const cols: string[] = ['user_id'];
    const vals: unknown[] = [userId];
    const placeholders: string[] = ['$1'];
    let idx = 2;

    try {
      for (const [prop, val] of Object.entries(item)) {
        const colName = checkedColumn(prop === 'id' ? this.idField : this.toCol(prop), prop, `${this.tableName} insert`);
        cols.push(colName);
        vals.push(this.toPGValue(colName, val));
        placeholders.push(`$${idx}`);
        idx++;
      }
    } catch (err) {
      return callback(err as Error);
    }

    const sql = `INSERT INTO ${this.tableName} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
    queryable.query(sql, vals)
      .then((res: PGResult) => callback(null, this.rowToItem(res.rows[0])))
      .catch((err: Error) => {
        DatabasePG.handleDuplicateError(err);
        callback(err);
      });
  }

  findOneAndUpdate (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<T | null>): void {
    this._findOneAndUpdateOn(this.db, userOrUserId, query, updatedData, callback);
  }

  /** Transaction-aware variant: runs the UPDATE via the supplied `queryable`.
   *  See the class note on the `_<method>On` variants. */
  _findOneAndUpdateOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<T | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    let built;
    try {
      built = this._buildUpdateClauses(updatedData, 1);
    } catch (err) {
      // An unsupported update path is a programming error; surface it on the
      // callback rather than throwing synchronously, and leave the row alone.
      return callback(err as Error);
    }
    const { setClauses, unsetClauses, incClauses, params, nextIdx } = built;

    const allClauses = [...setClauses, ...unsetClauses, ...incClauses];
    if (allClauses.length === 0) {
      return this._findOneOn(queryable, userOrUserId, query, null, callback);
    }

    const where = this.buildWhere(userId, query, nextIdx);

    const sql = `UPDATE ${this.tableName} SET ${allClauses.join(', ')} ${where.text} RETURNING *`;
    const allParams = [...params, ...where.params];

    queryable.query(sql, allParams)
      .then((res: PGResult) => {
        callback(null, res.rows.length > 0 ? this.rowToItem(res.rows[0]) : null);
      })
      .catch((err: Error) => {
        DatabasePG.handleDuplicateError(err);
        callback(err);
      });
  }

  updateOne (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<T | null>): void {
    this.findOneAndUpdate(userOrUserId, query, updatedData, callback);
  }

  updateMany (userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<{ modifiedCount: number }>): void {
    this._updateManyOn(this.db, userOrUserId, query, updatedData, callback);
  }

  /**
   * One `UPDATE ... SET col = jsonb_set(...) WHERE <query> AND <guards>`.
   * Under READ COMMITTED a concurrent UPDATE of the same row waits for the row
   * lock and then re-checks the WHERE on the new row version, so of two callers
   * racing on the same guard exactly one matches, whichever process they run in.
   */
  compareAndSetJson (userOrUserId: UserOrId, query: Query, guards: JsonGuard[], sets: JsonSet[], callback: Callback<boolean>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const params: unknown[] = [];
    const bind = (v: unknown): string => { params.push(v); return '$' + params.length; };
    const jsonCol = (path: string[]): string => {
      const col = this.toCol(path[0]);
      if (!this.isJsonbCol(col)) throw new Error(`compareAndSetJson: "${path[0]}" is not a JSON field of ${this.tableName}`);
      return col;
    };
    let sql: string;
    try {
      assertCompareAndSet(guards, sets);
      // Sets grouped per column: nested jsonb_set calls, one assignment each.
      const exprs = new Map<string, string>();
      for (const s of sets) {
        const col = jsonCol(s.path);
        const inner = exprs.get(col) ?? `COALESCE(${col}, '{}'::jsonb)`;
        exprs.set(col, `jsonb_set(${inner}, ${bind(s.path.slice(1))}::text[], ${bind(JSON.stringify(s.value))}::jsonb, true)`);
      }
      const setSql = [...exprs].map(([col, expr]) => `${col} = ${expr}`).join(', ');
      const where = this.buildWhere(userId, query, params.length + 1);
      params.push(...where.params);
      const conds = [where.text];
      for (const g of guards) {
        const col = jsonCol(g.path);
        const p = bind(g.path.slice(1));
        if (g.eq !== undefined) {
          conds.push(`(${col} #>> ${p}::text[]) = ${bind(String(g.eq))}`);
        } else if (g.lt !== undefined) {
          // CASE, not AND: PG does not promise evaluation order, and the cast
          // must never run on a non-number.
          conds.push(`(CASE WHEN jsonb_typeof(${col} #> ${p}::text[]) = 'number' THEN (${col} #>> ${p}::text[])::numeric < ${bind(g.lt)} ELSE false END)`);
        } else {
          conds.push(`(${col} #> ${p}::text[] IS NULL OR jsonb_typeof(${col} #> ${p}::text[]) = 'null')`);
        }
      }
      // jsonb_set writes nothing when a set's parent is not an object, while the
      // row still counts as matched: require the parent, so `true` means written.
      for (const s of sets) {
        const col = jsonCol(s.path);
        const parent = s.path.slice(1, -1);
        conds.push(parent.length === 0
          ? `jsonb_typeof(COALESCE(${col}, '{}'::jsonb)) = 'object'`
          : `jsonb_typeof(${col} #> ${bind(parent)}::text[]) = 'object'`);
      }
      sql = `UPDATE ${this.tableName} SET ${setSql} ${conds.join(' AND ')}`;
    } catch (err) {
      return callback(err as Error);
    }
    this.db.query(sql, params)
      .then((res: PGResult) => callback(null, res.rowCount === 1))
      .catch(callback);
  }

  /** Transaction-aware variant: runs the UPDATE via the supplied `queryable`.
   *  See the class note on the `_<method>On` variants. */
  _updateManyOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<{ modifiedCount: number }>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    let built;
    try {
      built = this._buildUpdateClauses(updatedData, 1);
    } catch (err) {
      return callback(err as Error);
    }
    const { setClauses, unsetClauses, incClauses, params, nextIdx } = built;

    const allClauses = [...setClauses, ...unsetClauses, ...incClauses];
    if (allClauses.length === 0) return callback(null, { modifiedCount: 0 });

    const where = this.buildWhere(userId, query, nextIdx);

    const sql = `UPDATE ${this.tableName} SET ${allClauses.join(', ')} ${where.text}`;
    const allParams = [...params, ...where.params];

    queryable.query(sql, allParams)
      .then((res: PGResult) => callback(null, { modifiedCount: res.rowCount }))
      .catch(callback);
  }

  _buildUpdateClauses (updatedData: UpdateData, startIdx: number): { setClauses: string[], unsetClauses: string[], incClauses: string[], params: unknown[], nextIdx: number } {
    const input: UpdateData = Object.assign({}, updatedData);
    const setClauses: string[] = [];
    const unsetClauses: string[] = [];
    const incClauses: string[] = [];
    const params: unknown[] = [];
    let idx = startIdx;

    // Extract the update operators
    const $set: Record<string, unknown> = input.$set || {};
    delete input.$set;
    const $unset: Record<string, unknown> = input.$unset || {};
    delete input.$unset;
    const $inc: Record<string, unknown> = input.$inc || {};
    delete input.$inc;
    const $min: Record<string, unknown> = input.$min || {};
    delete input.$min;
    const $max: Record<string, unknown> = input.$max || {};
    delete input.$max;
    delete input.$pull; // Not supported: dropped without effect (no subclass handles it)

    // Remaining plain properties are treated as $set
    for (const [k, v] of Object.entries(input)) {
      if (!k.startsWith('$')) {
        $set[k] = v;
      }
    }

    // One-level merge per the shared update-path contract
    // (interfaces/_shared/updatePath.ts). Two channels reach the same merge
    // map: the object form { data: { k: v } }, whose sub-keys are LITERAL and
    // may themselves contain dots, and the explicit `data.k` form, which allows
    // exactly one dot. The object form must therefore feed the map directly and
    // never be re-encoded as a dotted string, or a legitimate sub-key such as
    // 'com.example.app' would be re-parsed and rejected.
    // The per-column maps have no prototype: their keys are client-chosen,
    // and a `__proto__` sub-key must stay an entry.
    const jsonbUpdates: Record<string, Record<string, unknown>> = {};

    for (const [k, v] of Object.entries($set)) {
      if (v != null && typeof v === 'object' && !Array.isArray(v)) {
        const snakeCol = this.toCol(k);
        if (this.isJsonbCol(snakeCol)) {
          if (!jsonbUpdates[snakeCol]) jsonbUpdates[snakeCol] = Object.create(null);
          for (const [subKey, subVal] of Object.entries(v as Record<string, unknown>)) {
            // null is the removal marker further down.
            jsonbUpdates[snakeCol][subKey] = subVal;
          }
          delete $set[k];
        }
      }
    }

    // Explicit one-level keys (e.g. clientData.key or data.key).
    const dotSetKeys = Object.keys($set).filter((k) => k.includes('.'));
    const dotUnsetKeys = Object.keys($unset).filter((k) => k.includes('.'));

    for (const key of dotSetKeys) {
      const { field, entry } = splitUpdatePath(key);
      const snakeCol = this.toCol(field);
      if (!jsonbUpdates[snakeCol]) jsonbUpdates[snakeCol] = Object.create(null);
      jsonbUpdates[snakeCol][entry as string] = $set[key];
      delete $set[key];
    }
    for (const key of dotUnsetKeys) {
      const { field, entry } = splitUpdatePath(key);
      const snakeCol = this.toCol(field);
      if (!jsonbUpdates[snakeCol]) jsonbUpdates[snakeCol] = Object.create(null);
      jsonbUpdates[snakeCol][entry as string] = null;
      delete $unset[key];
    }

    if (Object.keys(jsonbUpdates).length > 0) {
      for (const [snakeCol, updates] of Object.entries(jsonbUpdates)) {
        const keysToSet: Record<string, unknown> = Object.create(null);
        const keysToRemove: string[] = [];
        for (const [k, v] of Object.entries(updates)) {
          if (v === null) {
            keysToRemove.push(k);
          } else {
            keysToSet[k] = v;
          }
        }
        let expr = `COALESCE(${snakeCol}, '{}'::jsonb)`;
        if (Object.keys(keysToSet).length > 0) {
          // Parenthesize so `-` (key removal) applies to the merged result,
          // not just the new data. PG's `-` binds tighter than `||`.
          expr = `(${expr} || $${idx}::jsonb)`;
          params.push(JSON.stringify(keysToSet));
          idx++;
        }
        for (const key of keysToRemove) {
          expr = `${expr} - $${idx}`;
          params.push(key);
          idx++;
        }
        setClauses.push(`${snakeCol} = ${expr}`);
      }
    }

    // $set (plain properties)
    for (const [k, v] of Object.entries($set)) {
      if (k.includes('.')) continue; // already handled
      const col = this.toCol(k);
      setClauses.push(`${col} = $${idx}`);
      params.push(this.toPGValue(col, v));
      idx++;
    }

    // $unset (set to NULL)
    for (const k of Object.keys($unset)) {
      if (k.includes('.')) continue; // already handled
      const col = this.toCol(k);
      unsetClauses.push(`${col} = NULL`);
    }

    // $inc: group dotted-path entries by topKey so multiple JSONB-path
    // increments on the same column produce ONE nested jsonb_set clause.
    // Postgres rejects `SET col = …, col = …` ("multiple assignments to same
    // column"), which is exactly what batched API calls produce when
    // accessTracking is on (e.g. $inc: { 'calls.events:get': 1, 'calls.accesses:get': 1 }).
    const dottedByTopKey: Record<string, Array<[string, unknown]>> = {};
    const bareInc: Array<[string, unknown]> = [];
    for (const [k, v] of Object.entries($inc)) {
      const { field, entry } = splitUpdatePath(k);
      if (entry != null) {
        if (dottedByTopKey[field] == null) dottedByTopKey[field] = [];
        dottedByTopKey[field].push([entry, v]);
      } else {
        bareInc.push([k, v]);
      }
    }
    for (const [topKey, entries] of Object.entries(dottedByTopKey)) {
      const snakeCol = this.toCol(topKey);
      // Nest jsonb_set: each call wraps the previous expression. Each one reads
      // (snakeCol->>$key) from the ORIGINAL column (not the partially-built
      // expression): every entry increments its own stored value.
      let expr = `COALESCE(${snakeCol}, '{}'::jsonb)`;
      for (const [jsonbKey, v] of entries) {
        expr =
          `jsonb_set(${expr}, ARRAY[$${idx}]::text[], ` +
          `to_jsonb(COALESCE((${snakeCol}->>$${idx})::numeric, 0) + $${idx + 1}))`;
        params.push(jsonbKey, v);
        idx += 2;
      }
      incClauses.push(`${snakeCol} = ${expr}`);
    }
    for (const [k, v] of bareInc) {
      const col = this.toCol(k);
      incClauses.push(`${col} = COALESCE(${col}, 0) + $${idx}`);
      params.push(v);
      idx++;
    }

    // $min / $max, same grammar as $inc: a one-level entry is grouped per
    // column so the column is assigned once, a bare key acts on the column.
    // A missing entry stores the operand, which LEAST/GREATEST over NULL gives.
    for (const [, source, sqlFn] of [
      ['$min', $min, 'LEAST'] as const,
      ['$max', $max, 'GREATEST'] as const
    ]) {
      const dottedByCol: Record<string, Array<[string, unknown]>> = {};
      for (const [k, v] of Object.entries(source)) {
        const { field, entry } = splitUpdatePath(k);
        if (entry != null) {
          if (dottedByCol[field] == null) dottedByCol[field] = [];
          dottedByCol[field].push([entry, v]);
        } else {
          const col = this.toCol(k);
          setClauses.push(`${col} = ${sqlFn}(${col}, $${idx})`);
          params.push(v);
          idx++;
        }
      }
      for (const [topKey, entries] of Object.entries(dottedByCol)) {
        const snakeCol = this.toCol(topKey);
        let expr = `COALESCE(${snakeCol}, '{}'::jsonb)`;
        for (const [jsonbKey, v] of entries) {
          expr =
            `jsonb_set(${expr}, ARRAY[$${idx}]::text[], ` +
            `to_jsonb(${sqlFn}((${snakeCol}->>$${idx})::numeric, $${idx + 1}::numeric)))`;
          params.push(jsonbKey, v);
          idx += 2;
        }
        setClauses.push(`${snakeCol} = ${expr}`);
      }
    }

    return { setClauses, unsetClauses, incClauses, params, nextIdx: idx };
  }

  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void {
    this.updateMany(userOrUserId, query, { $set: { deleted: require('unix-timestamp').now() } }, callback);
  }

  removeOne (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const where = this.buildWhere(userId, query);

    const sql = `DELETE FROM ${this.tableName} WHERE ctid IN (SELECT ctid FROM ${this.tableName} ${where.text} LIMIT 1)`;
    this.db.query(sql, where.params)
      .then((res: PGResult) => callback(null, res.rowCount))
      .catch(callback);
  }

  removeMany (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const where = this.buildWhere(userId, query);

    const sql = `DELETE FROM ${this.tableName} ${where.text}`;
    this.db.query(sql, where.params)
      .then((res: PGResult) => callback(null, res.rowCount))
      .catch(callback);
  }

  removeAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeMany(userOrUserId, {}, callback);
  }

  count (userOrUserId: UserOrId, query: Query, callback: Callback<number>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    if (this.hasDeletedCol) query.deleted = null;
    if (this.hasHeadIdCol) query.headId = null;

    const where = this.buildWhere(userId, query);
    const sql = `SELECT COUNT(*)::int AS cnt FROM ${this.tableName} ${where.text}`;
    this.db.query(sql, where.params)
      .then((res: PGResult) => callback(null, res.rows[0].cnt as number))
      .catch(callback);
  }

  /** Bytes of a JSON field (its `jsonb` text form) of the live items, against `cap`. */
  async fieldSizes (userOrUserId: UserOrId, field: string, cap: number): Promise<SizeFigure> {
    const col = checkedColumn(this.toCol(field), field, `${this.tableName} sizes`);
    return await this._figureOf(userOrUserId, `octet_length(${col}::text)`, cap);
  }

  /** How many live items have the integer SQL expression `measure` above `cap`, and its largest value. */
  async _figureOf (userOrUserId: UserOrId, measure: string, cap: number): Promise<SizeFigure> {
    const query: Query = {};
    if (this.hasDeletedCol) query.deleted = null;
    if (this.hasHeadIdCol) query.headId = null;
    const where = this.buildWhere(this.getUserIdFromUserOrUserId(userOrUserId), query);
    const res = await this.db.query(
      `SELECT COUNT(*) FILTER (WHERE size > $${where.nextIdx})::int AS n_over, COALESCE(MAX(size), 0)::int AS n_max FROM (SELECT ${measure} AS size FROM ${this.tableName} ${where.text}) sizes`,
      [...where.params, cap]);
    return { over: res.rows[0].n_over as number, max: res.rows[0].n_max as number };
  }

  countAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const sql = `SELECT COUNT(*)::int AS cnt FROM ${this.tableName} WHERE user_id = $1`;
    this.db.query(sql, [userId])
      .then((res: PGResult) => callback(null, res.rows[0].cnt as number))
      .catch(callback);
  }

  async * iterateAll (): AsyncGenerator<T | null> {
    const res = await this.db.query(`SELECT * FROM ${this.tableName}`);
    for (const row of res.rows) {
      yield this.rowToItem(row);
    }
  }

  // ---- Whole-collection helpers (test fixtures, restore) ----

  findAll (userOrUserId: UserOrId, options: Options, callback: Callback<Array<T | null>>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    this._findInternal(userId, {}, options, callback);
  }

  insertMany (userOrUserId: UserOrId, items: Array<Partial<T>>, callback: Callback<void>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    if (!items || items.length === 0) return callback(null);

    // Every statement is built before the first one runs: this is the restore
    // path, whose items come from a backup file, so a key that is not a column
    // name refuses the whole batch with nothing written.
    const doInserts = async (): Promise<void> => {
      const statements: Array<{ sql: string, vals: unknown[] }> = [];
      for (const item of items) {
        const prepared = this.toStorageItem(userId, this.applyDefaults(item));
        const cols: string[] = ['user_id'];
        const vals: unknown[] = [userId];
        const placeholders: string[] = ['$1'];
        let idx = 2;

        for (const [prop, val] of Object.entries(prepared)) {
          const colName = checkedColumn(prop === 'id' ? this.idField : this.toCol(prop), prop, `${this.tableName} import`);
          cols.push(colName);
          vals.push(this.toPGValue(colName, val));
          placeholders.push(`$${idx}`);
          idx++;
        }

        statements.push({ sql: `INSERT INTO ${this.tableName} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`, vals });
      }
      // One transaction: a restore targets an empty account, so a row already
      // stored (or a repeated id) refuses the whole batch, nothing written.
      const run = async (q: PgDbLike): Promise<void> => {
        for (const { sql, vals } of statements) {
          await q.query(sql, vals);
        }
      };
      const withTx = (this.db as PgDbLike & { withTransaction?: <R>(fn: (client: PgDbLike) => Promise<R>) => Promise<R> }).withTransaction;
      if (withTx != null && statements.length > 1) {
        await withTx.call(this.db, run);
      } else {
        await run(this.db);
      }
    };

    doInserts().then(() => callback(null)).catch((err: Error) => {
      DatabasePG.handleDuplicateError(err);
      callback(err);
    });
  }

  dropCollection (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  dropCollectionFully (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  listIndexes (_userOrUserId: UserOrId, _options: unknown, callback: Callback<Array<T | null>>): void {
    callback(null, []);
  }

  /** `updateIfNeededCallback` only ever receives non-null items: null rows
   *  are skipped before it is invoked. */
  findAndUpdateIfNeeded (userOrUserId: UserOrId, query: Query, options: Options, updateIfNeededCallback: (item: T) => UpdateData | null, callback: Callback<{ count: number }>): void {
    this._findAndUpdateIfNeededOn(this.db, userOrUserId, query, options, updateIfNeededCallback, callback);
  }

  /** Transaction-aware variant: runs the SELECT and every per-row UPDATE via
   *  the supplied `queryable`, so the whole recompute pass stays inside one
   *  transaction. See the class note on the `_<method>On` variants. */
  _findAndUpdateIfNeededOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, options: Options, updateIfNeededCallback: (item: T) => UpdateData | null, callback: Callback<{ count: number }>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const where = this.buildWhere(userId, query);
    const orderBy = this.buildOrderBy(options);

    const sql = `SELECT * FROM ${this.tableName} ${where.text} ${orderBy}`;
    queryable.query(sql, where.params)
      .then(async (res: PGResult) => {
        let updatesDone = 0;
        for (const row of res.rows) {
          const item = this.rowToItem(row);
          if (item == null) continue;
          const updateQuery = updateIfNeededCallback(item);
          if (updateQuery == null) continue;
          await new Promise<void>((resolve, reject) => {
            this._findOneAndUpdateOn(queryable, userOrUserId, { id: item.id }, updateQuery,
              (err: Error | null) => err ? reject(err) : resolve());
          });
          updatesDone++;
        }
        callback(null, { count: updatesDone });
      })
      .catch(callback);
  }

  // ---- Migration methods ----

  exportAll (userOrUserId: UserOrId, callback: Callback<Array<T | null>>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const sql = `SELECT * FROM ${this.tableName} WHERE user_id = $1`;
    this.db.query(sql, [userId])
      .then((res: PGResult) => callback(null, this.rowsToItems(res.rows)))
      .catch(callback);
  }

  importAll (userOrUserId: UserOrId, items: T[], callback: Callback<void>): void {
    if (!items || items.length === 0) return callback(null);
    this.insertMany(userOrUserId, items, callback);
  }

  clearAll (userOrUserId: UserOrId, callback: Callback<number>): void {
    this.removeAll(userOrUserId, callback);
  }

  // ---- Defaults ----

  /** Subclasses override to complete partial items (mint ids, defaults). The
   *  base copy-through cast is honest for the default `T = StoredItem` (all
   *  fields optional); collection subclasses MUST refine when `T` has
   *  required fields. */
  applyDefaults (item: Partial<T>): T {
    return Object.assign({}, item) as T;
  }

  /** Subclasses override to change the stored form of a completed item (after
   *  `applyDefaults`, so integrity is computed on the item, not the row).
   *  Properties of the result map to columns. */
  toStorageItem (_userId: string, item: T): T {
    return item;
  }
}

export { BaseStoragePG };
export type { PgDbLike };
