/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, UpdateData, FindOptions, SizeFigure, HeldExceptions } from '../../../../interfaces/_shared/types.ts';
import type { StoredAccess } from '../../../../interfaces/_shared/domain.ts';
import type { DbRow } from './BaseStorageSQLite.ts';
import type { SqliteDb, SqlParam } from '../types.ts';
import type { JsonGuard, JsonSet } from '../../../../interfaces/_shared/jsonPath.ts';
import type { TokenProtection, ExportAccessesOptions } from '../../../../interfaces/_shared/tokenProtection.ts';
import { itemsReportingUnreadable, isSealedValue, SEALED_PREFIX, refuseIntegrityValueCondition } from '../../../../interfaces/_shared/tokenProtection.ts';
import {
  sealPeerEndpoints, openPeerEndpoints, openPeerEndpointsForPass, withPeerEndpointsMovedOut, peerEndpointsMovedOut, peerEndpointsMovedBack,
  logUnreadablePeerEndpointsOnce, hasClearPeerEndpoint, normalizedPeerEndpoints
} from '../../../../interfaces/_shared/peerEndpoints.ts';
const require = createRequire(import.meta.url);

/** `clientData.cmc` still holding a token-bearing peer endpoint (a superset: the pass decides per row). */
const CLEAR_PEER_ENDPOINTS_SQL = '(json_extract(data, \'$.clientData.cmc.counterparty.apiEndpoint\') LIKE \'%@%\'' +
  ' OR json_extract(data, \'$.clientData.cmc.backChannelApiEndpoint\') LIKE \'%@%\')';
/** The stored key of the sealed peer endpoints in the data JSON. */
const PEER_ENDPOINTS_ENC = 'peerEndpointsEnc';
/** On an item read with unreadable peer endpoints: their stored value (not serialized). */
const UNREADABLE_STORED_PEER = Symbol('access-peer-endpoints-unreadable');
/** On an item to write: the stored peer endpoints to keep as they are (not serialized). */
const KEEP_STORED_PEER = Symbol('access-peer-endpoints-keep-stored');

/** Accesses whose unreadable integrity was logged by this process (once each, bounded). */
const unreadableIntegrityLogged = new Set<string>();

/** `data.integrity` stored in clear (a row not converted yet). */
const CLEAR_INTEGRITY_SQL = '(json_extract(data, \'$.integrity\') IS NOT NULL AND substr(json_extract(data, \'$.integrity\'), 1, 7) <> \'sealed:\')';
/** `data.integrity` stored sealed (under any key). */
const SEALED_INTEGRITY_SQL = '(substr(json_extract(data, \'$.integrity\'), 1, 7) = \'sealed:\')';
const { foreignKeyError } = require('../../../../interfaces/_shared/tokenProtection.ts');

const { BaseStorageSQLite, decorateSQLiteDuplicateError } = require('./BaseStorageSQLite.ts') as typeof import('./BaseStorageSQLite.ts');
const { UserBaseStorageDb } = require('../userBaseStorage/UserBaseStorageDb.ts');
const { createId: generateId } = require('@paralleldrive/cuid2');
// Bearer secrets from node:crypto (ids keep cuid2).
const { secureToken } = require('../../../../interfaces/_shared/secureToken.ts');
const timestamp = require('unix-timestamp');
const fs = require('fs');
const path = require('path');
const { _internals } = require('../_internals.ts');
const concurrentSafeWrite = require('../concurrentSafeWrite.ts');

const logger = _internals.lazyLogger('storage:accesses-sqlite');

type IntegrityAccesses = {
  isActive: boolean;
  set: (access: AccessItem, recompute?: boolean) => void;
  /** The previous (row-form) hash; the upgrade pass refuses to run without it. */
  rowFormHash: (access: AccessItem) => string;
};
/** Failed user ids named in the summary warning (the per-user errors name them all). */
const MAX_FAILED_USERS_LISTED = 20;
type RecomputeResult = { scanned: number; rewritten: number; unverified: number; failedUsers: number };

/** Rows whose stored form differs from the wire form (see `composeWireAccess`). */
const VERSIONED_ROWS_WHERE = 'head_id IS NOT NULL' +
  ' OR json_extract(data, \'$.serial\') IS NOT NULL' +
  ' OR json_extract(data, \'$.modifiedBySerial\') IS NOT NULL' +
  ' OR json_extract(data, \'$.createdBySerial\') IS NOT NULL';

/** Written in the users base directory once the recompute below completed. */
const INTEGRITY_WIRE_FORM_MARKER = 'accesses-integrity-wire-form.done';
/** Storage item for this collection: the canonical stored shape (rows are
 *  the base's DbRow). */
type AccessItem = StoredAccess;
type AccessUpdate = UpdateData & { modified?: number; integrity?: string | null };

/**
 * Fail loudly, at the write site, if integrity is active but the access
 * about to be persisted carries no `integrity` value. Without this the
 * gap only surfaces one operation later, when a full-store integrity scan
 * reports "access has no integrity property", far from the write that
 * produced it. The integrity ref being a required constructor argument, the
 * cause this guards is a business-side `set()` that failed to stamp.
 */
function assertIntegritySet (access: AccessItem): void {
  if (access.integrity != null) return;
  throw new Error(
    'access persisted without an integrity property while integrity is active' +
    ' (name=' + JSON.stringify(access.name) + ', id=' + JSON.stringify(access.id) +
    ', pid=' + process.pid + ')'
  );
}

/** An access whose stored token does not open: never returned without its token. */
function tokenUnreadable (accessId: unknown, reason: string): Error {
  const err = new Error('access ' + JSON.stringify(accessId) + ': stored token unreadable (' + reason + ')') as Error & { accessId: unknown };
  err.name = 'TokenUnreadableError';
  err.accessId = accessId;
  return err;
}

function requireUserId (userId: string | null | undefined): string {
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new Error('AccessesSQLite: the user id of the database is required to read or write a token');
  }
  return userId;
}

type UserDbHandle = { db: SqliteDb, userId?: string | null, readyTables?: Set<string> };
type TokenPassResult = { rows: number; skipped: number };
/** What a pass did to the peer endpoints: rows moved or re-sealed, and the ones that do not open (ids). */
type PeerPassReport = { peerEndpoints: number; unreadable: Array<{ userId: string; id: string }> };

class AccessesSQLite extends BaseStorageSQLite<AccessItem> {
  integrityAccesses: IntegrityAccesses;
  tokenProtection: TokenProtection;

  constructor (integrityAccesses: IntegrityAccesses, tokenProtection: TokenProtection) {
    super();
    this.tableName = 'accesses';
    this.hasDeletedCol = true;
    this.hasHeadIdCol = true;
    this.defaultSort = 'json_extract(data, \'$.name\') ASC';
    if (integrityAccesses == null) {
      throw new Error(
        'AccessesSQLite requires an integrityAccesses ref — pass ' +
        '{ isActive: false, set: () => {} } explicitly for integrity-less contexts'
      );
    }
    if (tokenProtection == null) {
      throw new Error('AccessesSQLite requires a tokenProtection ref (access tokens are never stored in clear)');
    }
    this.integrityAccesses = integrityAccesses;
    this.tokenProtection = tokenProtection;
  }

  // ---- Token at rest: `token` (item) <-> `tokenHash` + `tokenEnc` (data JSON) ----
  // The item above this class always carries the clear token; the stored data
  // never does once converted (see `protectClearRowsOfUser`).

  /** Whether the stored data holds an `integrity` value in clear. */
  static hasClearIntegrity (data: Record<string, unknown>): boolean {
    return typeof data.integrity === 'string' && !isSealedValue(data.integrity);
  }

  /**
   * The stored data with `token` replaced by its pair and `integrity` sealed,
   * in place (key order kept). `fromItem`: the data is an item from above the
   * engine, which never carries a stored form, so every `integrity` string is
   * sealed (a `sealed:`-looking one reads back as the same public string);
   * otherwise (stored data: conversion, re-key) a value already sealed is left.
   */
  protectData (userId: string, data: Record<string, unknown>, fromItem: boolean = false): Record<string, unknown> {
    const sealIntegrity = fromItem ? typeof data.integrity === 'string' : AccessesSQLite.hasClearIntegrity(data);
    if (data.token == null && !sealIntegrity) return data;
    let tokenHash: string | null = null;
    let tokenEnc: string | null = null;
    if (data.token != null) {
      if (typeof data.token !== 'string') throw new TypeError('accesses: token must be a string');
      tokenHash = this.tokenProtection.hashAccessToken(userId, data.token);
      tokenEnc = this.tokenProtection.sealAccessToken(userId, tokenHash, data.token);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === 'integrity' && sealIntegrity) out[k] = this.tokenProtection.sealAccessIntegrity(userId, v as string);
      else if (tokenHash == null) out[k] = v;
      else if (k === 'token') { out.tokenHash = tokenHash; out.tokenEnc = tokenEnc; } else if (k !== 'tokenHash' && k !== 'tokenEnc') out[k] = v;
    }
    return out;
  }

  /**
   * The public `integrity` of a stored value: a clear one as stored, a sealed
   * one opened. One that does not open is logged (ids only) and gives
   * undefined: the item is returned without it.
   */
  openedIntegrity (userId: string | null | undefined, stored: unknown, accessId: unknown): unknown {
    if (!isSealedValue(stored)) return stored;
    try {
      return this.tokenProtection.openAccessIntegrity(requireUserId(userId), stored);
    } catch (err) {
      const key = JSON.stringify([userId, accessId]);
      if (!unreadableIntegrityLogged.has(key)) {
        if (unreadableIntegrityLogged.size >= 10000) unreadableIntegrityLogged.clear();
        unreadableIntegrityLogged.add(key);
        logger.error('access ' + JSON.stringify(accessId) + ' of user ' + JSON.stringify(userId) +
          ': stored integrity unreadable, returned without it (' + (err as Error).message + ')');
      }
      return undefined;
    }
  }

  /**
   * The stored data with `peerEndpoints` sealed as `peerEndpointsEnc`, bound
   * to the item's id (an item never carries the stored form: one there is
   * dropped).
   */
  sealPeerData (userId: string, data: Record<string, unknown>): Record<string, unknown> {
    const keep = (data as Record<symbol, unknown>)[KEEP_STORED_PEER];
    if (!('peerEndpoints' in data) && !(PEER_ENDPOINTS_ENC in data) && keep == null) return data;
    if (normalizedPeerEndpoints(data.peerEndpoints) != null && (typeof data.id !== 'string' || data.id.length === 0)) {
      throw new TypeError('accesses: an item carrying peer endpoints needs its id');
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === PEER_ENDPOINTS_ENC) continue;
      if (k === 'peerEndpoints') {
        const sealed = normalizedPeerEndpoints(v) == null ? null : sealPeerEndpoints(this.tokenProtection, userId, data.id as string, v);
        if (sealed != null) out[PEER_ENDPOINTS_ENC] = sealed;
      } else out[k] = v;
    }
    if (typeof keep === 'string' && !('peerEndpoints' in data)) out[PEER_ENDPOINTS_ENC] = keep;
    return out;
  }

  /**
   * An update of an access whose stored peer endpoints did not open keeps
   * the stored value (the item reads without it) unless it writes them: a
   * value under a previous key stays for `rekey`, the usage tracking does not
   * erase it.
   */
  protected applyUpdateToItem (item: Record<string, unknown> | null, updatedData: UpdateData): Record<string, unknown> {
    const merged = super.applyUpdateToItem(item, updatedData);
    const stored = (item as Record<symbol, unknown> | null)?.[UNREADABLE_STORED_PEER];
    if (typeof stored !== 'string') return merged;
    const u = updatedData as Record<string, unknown>;
    const writes = [u, u.$set, u.$unset].some((sub) => sub != null && typeof sub === 'object' &&
      Object.keys(sub as Record<string, unknown>).some((k) => k === 'peerEndpoints' || k.startsWith('peerEndpoints.')));
    if (!writes) (merged as Record<symbol, unknown>)[KEEP_STORED_PEER] = stored;
    return merged;
  }

  /**
   * The stored data with `peerEndpointsEnc` opened to `peerEndpoints`. One
   * that does not open is logged (ids only) and dropped: the item is returned
   * without them (the relationship then behaves as one whose channel is not
   * established).
   */
  openPeerData (userId: string | null | undefined, data: Record<string, unknown>, accessId: unknown): Record<string, unknown> {
    if (!(PEER_ENDPOINTS_ENC in data)) return data;
    let pe: ReturnType<typeof openPeerEndpoints> = null;
    try {
      if (typeof accessId !== 'string') throw new Error('the row has no id');
      // Bound to this row: no fallback to another form on a lookup.
      pe = openPeerEndpoints(this.tokenProtection, requireUserId(userId), accessId, data[PEER_ENDPOINTS_ENC]);
    } catch (err) {
      logUnreadablePeerEndpointsOnce(logger, userId, accessId, (err as Error).message);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === PEER_ENDPOINTS_ENC) { if (pe != null) out.peerEndpoints = pe; } else if (k !== 'peerEndpoints') out[k] = v;
    }
    return out;
  }

  /** The stored data with its pair opened back to `token`, its `integrity` and its peer endpoints opened (key order kept). */
  openData (userId: string | null | undefined, data: Record<string, unknown>, accessId: unknown): Record<string, unknown> {
    data = this.openPeerData(userId, data, accessId);
    if (isSealedValue(data.integrity)) {
      data = Object.assign({}, data);
      const opened = this.openedIntegrity(userId, data.integrity, accessId);
      if (opened === undefined) delete data.integrity; else data.integrity = opened;
    }
    if (data.tokenEnc == null && !('tokenHash' in data)) return data;
    // A clear token (data not converted yet) is authoritative over a pair.
    let token: unknown = data.token;
    if (token == null && data.tokenEnc != null) {
      if (typeof data.tokenHash !== 'string') throw tokenUnreadable(accessId, 'the row has an encrypted token without its hash');
      try {
        token = this.tokenProtection.openAccessToken(requireUserId(userId), data.tokenHash, data.tokenEnc as string);
      } catch (err) {
        throw tokenUnreadable(accessId, (err as Error).message);
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === 'tokenHash') { if (token != null) out.token = token; } else if (k !== 'tokenEnc' && k !== 'token') out[k] = v;
    }
    if (out.token == null && token != null) out.token = token;
    return out;
  }

  protected itemToRow (item: Partial<AccessItem>, userId?: string | null): { id: string, head_id: SqlParam, deleted: SqlParam, data: string } {
    const hasPeer = 'peerEndpoints' in item || PEER_ENDPOINTS_ENC in item || (item as Record<symbol, unknown>)[KEEP_STORED_PEER] != null;
    if (item.token == null && typeof item.integrity !== 'string' && !hasPeer) return super.itemToRow(item, userId);
    const uid = requireUserId(userId);
    const data = hasPeer ? this.sealPeerData(uid, item as Record<string, unknown>) : item as Record<string, unknown>;
    return super.itemToRow(this.protectData(uid, data, true), userId);
  }

  /**
   * With `options.onUnreadableRow` (a whole-store read made for a report, the
   * integrity check), a row whose token does not open is reported there and
   * left out instead of failing the read. Without it the read throws, as every
   * lookup does. A database holding rows under another key still fails as a
   * whole (its first-use check).
   */
  exportAll (userOrUserId: UserOrId, callback: Callback<Array<AccessItem | null>>, options?: ExportAccessesOptions): void {
    const report = options?.onUnreadableRow;
    if (report == null) return super.exportAll(userOrUserId, callback);
    this._userDbAnd(userOrUserId, callback, (udb) => {
      const rows = udb.db.prepare<DbRow>('SELECT * FROM accesses').all();
      callback(null, itemsReportingUnreadable(rows, (r: DbRow) => this.rowToItem(r, udb.userId), report));
    });
  }

  /**
   * Maintenance tools only: replace the `clientData` of one access row (a
   * live, expired or deleted head, or a history row: `rowId` is the row's own
   * id) and, when given, its integrity, in one immediate transaction.
   * `rewrite` receives the row as stored now, read as an item, and returns the
   * new `clientData` and the integrity to store (a string; `undefined` keeps
   * the stored value), or null to write nothing; it must be synchronous (it
   * runs again when the transaction is retried). `integrityUnreadable`: the
   * stored integrity does not open, it is kept whatever is returned; a stored
   * null stays null. Only the `clientData` and `integrity` keys of the stored
   * data change (the integrity in the stored form of the row: sealed when it
   * was); the token pair, the peer endpoints and every other key are written
   * back as stored, and no history row is added. A row whose token does not
   * open is not written.
   * @returns whether the row was written
   */
  _rewriteClientData (userOrUserId: UserOrId, rowId: string,
    rewrite: (item: AccessItem, info: { integrityUnreadable: boolean }) => { clientData: unknown; integrity?: string } | null): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this._userDbAndWrite<boolean>(userOrUserId, (err, written) => err ? reject(err) : resolve(written === true), (udb) => {
        const userId = requireUserId(udb.userId);
        let written = false;
        udb.db.transaction(() => {
          written = false;
          const row = udb.db.prepare<DbRow>('SELECT * FROM accesses WHERE id = ?').get(rowId);
          if (row == null) return;
          let item: AccessItem | null;
          try {
            item = this.rowToItem(row, userId);
          } catch (e) {
            if ((e as Error).name === 'TokenUnreadableError') return;
            throw e;
          }
          if (item == null) return;
          const data: Record<string, unknown> = JSON.parse(row.data as string);
          const integrityUnreadable = data.integrity != null && item.integrity == null;
          const next = rewrite(item, { integrityUnreadable });
          if (next == null) return;
          const out: Record<string, unknown> = Object.assign({}, data, { clientData: next.clientData });
          if (next.clientData == null) delete out.clientData;
          if (data.integrity != null && !integrityUnreadable && typeof next.integrity === 'string') {
            out.integrity = isSealedValue(data.integrity) ? this.tokenProtection.sealAccessIntegrity(userId, next.integrity) : next.integrity;
          }
          written = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?').run(JSON.stringify(out), rowId, row.data).changes === 1;
        }).immediate();
        return written;
      });
    });
  }

  rowToItem (row: DbRow, userId?: string | null): AccessItem | null {
    let item = super.rowToItem(row, userId);
    const storedPeer = (item as Record<string, unknown> | null)?.[PEER_ENDPOINTS_ENC];
    if (item != null) item = this.openData(userId, item as Record<string, unknown>, row.id) as AccessItem;
    if (item != null && typeof storedPeer === 'string' && item.peerEndpoints == null) {
      // Unreadable: what a read-modify-write puts back unless it writes them.
      (item as Record<symbol, unknown>)[UNREADABLE_STORED_PEER] = storedPeer;
    }
    if (item && item.type === 'shared' && !('deviceName' in item)) {
      item.deviceName = null;
    }
    return item;
  }

  /** Rewrites a `token` condition into one on `tokenHash`. */
  tokenCondition (userId: string, value: unknown): unknown {
    const hash = (v: unknown): unknown => {
      if (v === null || v === undefined) return v;
      if (typeof v !== 'string') throw new TypeError('accesses: a token condition takes strings');
      return this.tokenProtection.hashAccessToken(userId, v);
    };
    if (value === null || value === undefined || typeof value !== 'object') return hash(value);
    if (Array.isArray(value)) throw new TypeError('accesses: unsupported token condition');
    const out: Record<string, unknown> = {};
    for (const [op, v] of Object.entries(value as Record<string, unknown>)) {
      if (op === '$eq' || op === '$ne') out[op] = hash(v);
      else if (op === '$in' && Array.isArray(v)) out[op] = v.map(hash);
      else throw new TypeError('accesses: unsupported token condition operator ' + JSON.stringify(op));
    }
    return out;
  }

  buildWhere (query: Record<string, unknown>, userId?: string | null): { sql: string, params: SqlParam[] } {
    if (query == null) return super.buildWhere(query, userId);
    refuseIntegrityValueCondition(query);
    for (const c of [query, ...(Array.isArray(query.$or) ? query.$or as Array<Record<string, unknown>> : [])]) {
      if (c != null && Object.keys(c).some((k) => k.startsWith('peerEndpoints') || k === PEER_ENDPOINTS_ENC)) {
        throw new TypeError('accesses: the peer endpoints are stored sealed, a query cannot test them');
      }
    }
    const hasOrToken = Array.isArray(query.$or) && (query.$or as Array<Record<string, unknown>>).some((c) => c != null && 'token' in c);
    if (!('token' in query) && !hasOrToken) return super.buildWhere(query, userId);
    const uid = requireUserId(userId);
    const q: Record<string, unknown> = Object.assign({}, query);
    if ('token' in q) {
      q.tokenHash = this.tokenCondition(uid, q.token);
      delete q.token;
    }
    if (hasOrToken) {
      q.$or = (query.$or as Array<Record<string, unknown>>).map((clause) => {
        if (clause == null || !('token' in clause)) return clause;
        // Same contract as the PostgreSQL engine: a plain value inside `$or`.
        if (clause.token != null && typeof clause.token === 'object') {
          throw new TypeError('accesses: a token condition inside $or takes a plain value');
        }
        const c: Record<string, unknown> = Object.assign({}, clause);
        c.tokenHash = this.tokenCondition(uid, clause.token);
        delete c.token;
        return c;
      });
    }
    return super.buildWhere(q, userId);
  }

  compareAndSetJson (userOrUserId: UserOrId, query: Record<string, unknown>, guards: JsonGuard[], sets: JsonSet[], callback: Callback<boolean>): void {
    const tokenPaths = new Set(['token', 'tokenHash', 'tokenEnc']);
    if ([...(guards || []), ...(sets || [])].some((g) => tokenPaths.has(g.path?.[0]))) {
      return callback(new Error('compareAndSetJson: the token is not a JSON field of accesses'));
    }
    if ([...(guards || []), ...(sets || [])].some((g) => g.path?.[0] === 'integrity')) {
      return callback(new Error('compareAndSetJson: the integrity of an access is stored sealed, not a JSON field'));
    }
    if ([...(guards || []), ...(sets || [])].some((g) => g.path?.[0] === 'peerEndpoints' || g.path?.[0] === PEER_ENDPOINTS_ENC)) {
      return callback(new Error('compareAndSetJson: the peer endpoints of an access are stored sealed, not a JSON field'));
    }
    super.compareAndSetJson(userOrUserId, query, guards, sets, callback);
  }

  /**
   * Before the first use of a user's database in this process: refuse rows
   * protected under another key, convert the rows still holding a clear token
   * (a database restored by file copy, or missed by the start-up walk). After
   * `bin/access-tokens.js unprotect` (its marker present), only the check
   * runs: a tool run before the rollback must not protect the rows again.
   */
  protected async onUserDbReady (udb: UserDbHandle): Promise<void> {
    if (udb.readyTables?.has('accesses')) return;
    if (tokensUnprotected()) {
      if (this.hasForeignKeyRowsOfUser(udb)) throw foreignKeyError('access rows of user ' + requireUserId(udb.userId));
      return; // not marked ready: converted at first use once the marker is gone
    }
    await this.protectClearRowsOfUser(udb);
    // Until the walk of this version completed, a database it did not visit
    // yet gets the rebind of its peer endpoints here (decrypts the values of
    // the relationship rows); afterwards the walk covered every database.
    if (!currentWalkDone(this.tokenProtection.kid)) await this.rebindPeerEndpointsOfUser(udb);
    udb.readyTables?.add('accesses');
  }

  /** The values of a user's database sealed under the configured key (`id`, `data`). */
  _ownKeyPeerRows (udb: UserDbHandle, limit?: number): DbRow[] {
    const own = SEALED_PREFIX + this.tokenProtection.kid + '.';
    return udb.db.prepare<DbRow>('SELECT id, data FROM accesses WHERE substr(json_extract(data, \'$.' + PEER_ENDPOINTS_ENC + '\'), 1, ?) = ?' +
      (limit != null ? ' LIMIT ' + Number(limit) : '')).all(own.length, own);
  }

  /**
   * One-time pass, per user database (the walk `v4`, or the first use before
   * it completed): the peer endpoints sealed under the configured key in the
   * first form (bound to the account only) re-sealed bound to their row, in
   * one write transaction, compare-and-set on the whole stored data. A value
   * is rebound only when it names the row's `clientData.cmc` endpoints; any
   * other value that does not open bound to its row is logged (ids only),
   * left and listed in `report`. A value under another key is left to
   * `rekey`. Idempotent.
   */
  async rebindPeerEndpointsOfUser (udb: UserDbHandle, report?: PeerPassReport): Promise<number> {
    const userId = requireUserId(udb.userId);
    if (this._ownKeyPeerRows(udb, 1).length === 0) return 0;
    const tp = this.tokenProtection;
    let count = 0;
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
      const upd = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?');
      for (const row of this._ownKeyPeerRows(udb)) {
        const data: Record<string, unknown> = JSON.parse(row.data as string);
        let opened: ReturnType<typeof openPeerEndpointsForPass>;
        try {
          opened = openPeerEndpointsForPass(tp, userId, row.id as string, data[PEER_ENDPOINTS_ENC], data.clientData);
        } catch (err) {
          logger.error('access peer endpoints: rebind: access ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(userId) +
            ': peer endpoints do not open bound to the access, left as is (' + (err as Error).message + ')');
          report?.unreadable.push({ userId, id: row.id as string });
          continue;
        }
        if (!opened.legacy) continue;
        const out: Record<string, unknown> = Object.assign({}, data);
        const sealed = sealPeerEndpoints(tp, userId, row.id as string, opened.value);
        if (sealed != null) out[PEER_ENDPOINTS_ENC] = sealed; else delete out[PEER_ENDPOINTS_ENC];
        const n = upd.run(JSON.stringify(out), row.id, row.data).changes;
        count += n;
        if (report != null) report.peerEndpoints += n;
      }
    }).immediate());
    if (count > 0) logger.info('access peer endpoints: ' + count + ' access rows of user ' + userId + ' bound to their access');
    return count;
  }

  /** The ids of the values under the configured key that do not open bound to their row (the operator tool only). */
  peerEndpointsNotOpeningOfUser (udb: UserDbHandle): string[] {
    const userId = requireUserId(udb.userId);
    const out: string[] = [];
    for (const row of this._ownKeyPeerRows(udb)) {
      try {
        openPeerEndpoints(this.tokenProtection, userId, row.id as string, JSON.parse(row.data as string)[PEER_ENDPOINTS_ENC]);
      } catch (_e) {
        out.push(row.id as string);
      }
    }
    return out;
  }

  /** Whether a user's database holds rows protected under another key. */
  hasForeignKeyRowsOfUser (udb: UserDbHandle): boolean {
    const kid = this.tokenProtection.kid;
    const sealedOwn = SEALED_PREFIX + kid + '.';
    return udb.db.prepare('SELECT 1 FROM accesses WHERE (json_extract(data, \'$.tokenHash\') IS NOT NULL' +
      ' AND json_extract(data, \'$.token\') IS NULL AND substr(json_extract(data, \'$.tokenHash\'), 1, ?) <> ?)' +
      ' OR (' + SEALED_INTEGRITY_SQL + ' AND substr(json_extract(data, \'$.integrity\'), 1, ?) <> ?) LIMIT 1')
      .get(kid.length + 1, kid + '.', sealedOwn.length, sealedOwn) != null;
  }

  /**
   * The stored data of `row` (a row of an earlier version) with the
   * token-bearing peer endpoints of its `clientData.cmc` moved to
   * `peerEndpointsEnc` (sealed; not kept on a deletion record), their
   * token-less form left in `clientData`, the integrity re-hashed when it
   * verifies (in the stored form of the row; any other value kept as
   * stored; removed while integrity is off). Null when there is nothing to
   * move.
   */
  _peerEndpointsMovedOutData (userId: string, row: DbRow, data: Record<string, unknown>): Record<string, unknown> | null {
    let item: AccessItem | null;
    try {
      item = this.rowToItem(row, userId);
    } catch (err) {
      if ((err as Error).name !== 'TokenUnreadableError') throw err;
      logger.error('access peer endpoints: access ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(userId) +
        ': its token does not open, the peer endpoints are left in clientData');
      return null;
    }
    if (item == null) return null;
    const moved = peerEndpointsMovedOut(item.clientData, item.peerEndpoints);
    if (moved == null) return null;
    const peerEndpoints = row.deleted != null ? null : moved.peerEndpoints;
    const out: Record<string, unknown> = Object.assign({}, data, { clientData: moved.clientData });
    delete out.peerEndpoints;
    delete out[PEER_ENDPOINTS_ENC];
    const sealed = sealPeerEndpoints(this.tokenProtection, userId, row.id as string, peerEndpoints);
    if (sealed != null) out[PEER_ENDPOINTS_ENC] = sealed;
    const integrity = this._integrityAfterMove(userId, data, item, Object.assign({}, item, moved, { peerEndpoints }));
    if (integrity === null) delete out.integrity;
    else if (integrity !== undefined) out.integrity = integrity;
    return out;
  }

  /**
   * The stored `integrity` for `next`, the new form of a row read as `item`:
   * while integrity is active, re-hashed when the stored value verifies on
   * `item` (sealed when the row's is); undefined: keep the stored value.
   * While integrity is off, null (removed) when the row holds one: it covered
   * the `clientData` the move changes.
   */
  _integrityAfterMove (userId: string, data: Record<string, unknown>, item: AccessItem, next: AccessItem): unknown {
    if (!this.integrityAccesses.isActive) return data.integrity != null ? null : undefined;
    if (item.integrity == null) return undefined;
    const check = Object.assign({}, item);
    this.integrityAccesses.set(check, true);
    if (check.integrity !== item.integrity) return undefined;
    const after = Object.assign({}, next);
    if (after.peerEndpoints == null) delete after.peerEndpoints;
    this.integrityAccesses.set(after, true);
    if (typeof after.integrity !== 'string') return undefined;
    return isSealedValue(data.integrity) ? this.tokenProtection.sealAccessIntegrity(userId, after.integrity) : after.integrity;
  }

  /**
   * Convert, in one write transaction, every row of a user's database holding
   * a clear token, a clear `integrity` or a token-bearing peer endpoint in
   * `clientData` (live, deleted, history); the clear token is authoritative
   * over a pair already there. Throws when rows are under another key.
   * Idempotent.
   */
  async protectClearRowsOfUser (udb: UserDbHandle): Promise<number> {
    const userId = requireUserId(udb.userId);
    if (this.hasForeignKeyRowsOfUser(udb)) throw foreignKeyError('access rows of user ' + userId);
    const toConvert = '(json_extract(data, \'$.token\') IS NOT NULL OR ' + CLEAR_INTEGRITY_SQL + ' OR ' + CLEAR_PEER_ENDPOINTS_SQL + ')';
    if (udb.db.prepare('SELECT 1 FROM accesses WHERE ' + toConvert + ' LIMIT 1').get() == null) return 0;
    let count = 0;
    const unreadable: unknown[] = [];
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
      const rows = udb.db.prepare<DbRow>('SELECT * FROM accesses WHERE ' + toConvert).all();
      // Compare-and-set on the whole stored data (one write transaction).
      const upd = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?');
      for (const row of rows) {
        let data = JSON.parse(row.data as string);
        // A legacy token stored as a number or a boolean: its string form.
        if (typeof data.token === 'number' || typeof data.token === 'boolean') data.token = String(data.token);
        if (data.token != null && typeof data.token !== 'string') { unreadable.push(row.id); continue; }
        // Peer endpoints still in `clientData` (before the token is protected: the move reads the row as stored).
        data = this._peerEndpointsMovedOutData(userId, Object.assign({}, row, { data: JSON.stringify(data) }), data) ?? data;
        const next = JSON.stringify(this.protectData(userId, data));
        if (next === row.data) continue; // an `@` that is no URL user part
        count += upd.run(next, row.id, row.data).changes;
      }
    }).immediate());
    if (count > 0) logger.info('access tokens at rest: ' + count + ' access rows of user ' + userId + ' protected');
    if (unreadable.length > 0) {
      logger.error('access tokens at rest: user ' + userId + ': access(es) ' + unreadable.map((id) => JSON.stringify(id)).join(', ') +
        ' hold a token that is not a string; left unconverted');
    }
    return count;
  }

  /**
   * Rollback aid: the clear token written back, the pair dropped, the public
   * `integrity` written back in clear (one that does not open is left sealed
   * and logged).
   */
  async unprotectRowsOfUser (udb: UserDbHandle, report?: PeerPassReport): Promise<number> {
    const userId = requireUserId(udb.userId);
    let count = 0;
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
      const rows = udb.db.prepare<DbRow>('SELECT * FROM accesses WHERE json_extract(data, \'$.tokenEnc\') IS NOT NULL' +
        ' OR ' + SEALED_INTEGRITY_SQL + ' OR json_extract(data, \'$.' + PEER_ENDPOINTS_ENC + '\') IS NOT NULL').all();
      const upd = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?');
      for (const row of rows) {
        const stored = JSON.parse(row.data as string);
        let data: Record<string, unknown> = stored;
        let peerLeft: unknown;
        let integrityRemoved = false;
        if (stored[PEER_ENDPOINTS_ENC] != null) {
          const moved = this._peerEndpointsMovedBackData(userId, row, stored);
          if (moved != null) {
            data = moved;
            integrityRemoved = stored.integrity != null && moved.integrity === undefined;
            if (report != null) report.peerEndpoints++;
          } else {
            // Unreadable: the value stays sealed (logged); the token and the
            // integrity of the row are written back all the same.
            peerLeft = stored[PEER_ENDPOINTS_ENC];
            report?.unreadable.push({ userId, id: row.id as string });
          }
        }
        data = this.openData(userId, data, row.id);
        if (peerLeft !== undefined) { delete data.peerEndpoints; data[PEER_ENDPOINTS_ENC] = peerLeft; }
        // unreadable: left as stored (the previous image reports it), never dropped here
        // (removed by the move back while integrity is off: stays removed)
        if (stored.integrity != null && data.integrity === undefined && !integrityRemoved) data.integrity = stored.integrity;
        count += upd.run(JSON.stringify(data), row.id, row.data).changes;
      }
    }).immediate());
    return count;
  }

  /**
   * Rollback aid: the stored data of `row` with its peer endpoints written
   * back into `clientData.cmc` (what the image before this storage reads),
   * `peerEndpointsEnc` dropped, the integrity re-hashed when it verifies.
   * Null (logged, ids only) when they do not open; throws the typed error
   * when the row's token does not open.
   */
  _peerEndpointsMovedBackData (userId: string, row: DbRow, stored: Record<string, unknown>): Record<string, unknown> | null {
    let pe: ReturnType<typeof openPeerEndpoints>;
    try {
      // Either sealed form (a value of the first form before its rebind, when it names the row's endpoints).
      pe = openPeerEndpointsForPass(this.tokenProtection, userId, row.id as string, stored[PEER_ENDPOINTS_ENC], stored.clientData).value;
    } catch (err) {
      logger.error('access peer endpoints: access ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(userId) +
        ': peer endpoints unreadable, left sealed (' + (err as Error).message + ')');
      return null;
    }
    // A token that does not open fails the row (as `openData` below would): it
    // is not reported as unreadable peer endpoints. Read without the stored
    // value (opened above).
    const withoutPeer = Object.assign({}, stored);
    delete withoutPeer[PEER_ENDPOINTS_ENC];
    const item = this.rowToItem(Object.assign({}, row, { data: JSON.stringify(withoutPeer) }), userId);
    if (item == null) return null;
    const clientData = peerEndpointsMovedBack(item.clientData, pe);
    const out: Record<string, unknown> = Object.assign({}, stored, { clientData });
    delete out[PEER_ENDPOINTS_ENC];
    const next = Object.assign({}, item, { clientData }) as AccessItem;
    delete next.peerEndpoints;
    const integrity = this._integrityAfterMove(userId, stored, item, next);
    if (integrity === null) delete out.integrity;
    else if (integrity !== undefined) out.integrity = integrity;
    return out;
  }

  /**
   * Re-hash and re-seal under the configured key the rows protected under one
   * of `previous` (token pair and sealed `integrity`, each recognised by its
   * key id). A value under a key not given is left and counted as skipped.
   */
  async rekeyRowsOfUser (udb: UserDbHandle, previous: TokenProtection[], report?: PeerPassReport): Promise<TokenPassResult> {
    const userId = requireUserId(udb.userId);
    const result: TokenPassResult = { rows: 0, skipped: 0 };
    const tp = this.tokenProtection;
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
      const rows = udb.db.prepare<DbRow>('SELECT id, data FROM accesses WHERE (json_extract(data, \'$.tokenEnc\') IS NOT NULL' +
        ' AND json_extract(data, \'$.token\') IS NULL) OR ' + SEALED_INTEGRITY_SQL +
        ' OR json_extract(data, \'$.' + PEER_ENDPOINTS_ENC + '\') IS NOT NULL').all();
      const upd = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?');
      for (const row of rows) {
        let data: Record<string, unknown> = JSON.parse(row.data as string);
        let changed = false;
        let skipped = false;
        if (data.tokenEnc != null && data.token == null && !tp.ownsHash(data.tokenHash as string)) {
          const from = previous.find((p) => p.ownsHash(data.tokenHash as string));
          if (from == null) skipped = true;
          else {
            const token = from.openAccessToken(userId, data.tokenHash as string, data.tokenEnc as string);
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(data)) {
              if (k === 'tokenHash') out.token = token; else if (k !== 'tokenEnc') out[k] = v;
            }
            data = this.protectData(userId, out);
            changed = true;
          }
        }
        if (isSealedValue(data.integrity) && !tp.ownsSealed(data.integrity)) {
          const stored = data.integrity;
          const from = previous.find((p) => p.ownsSealed(stored));
          let clear: string | null = null;
          if (from != null) {
            try {
              clear = from.openAccessIntegrity(userId, stored);
            } catch (err) {
              logger.error('access tokens at rest: rekey: access ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(userId) +
                ': integrity does not open under its previous key, left as is (' + (err as Error).message + ')');
            }
          }
          if (clear == null) skipped = true;
          else {
            data = Object.assign({}, data, { integrity: tp.sealAccessIntegrity(userId, clear) });
            changed = true;
          }
        }
        const peerStored = data[PEER_ENDPOINTS_ENC];
        if (isSealedValue(peerStored) && !tp.ownsSealed(peerStored)) {
          const from = previous.find((p) => p.ownsSealed(peerStored));
          let pe: ReturnType<typeof openPeerEndpoints> | undefined;
          if (from != null) {
            try {
              pe = openPeerEndpointsForPass(from, userId, row.id as string, peerStored, data.clientData).value;
            } catch (err) {
              logger.error('access peer endpoints: rekey: access ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(userId) +
                ': peer endpoints do not open under their previous key, left as is (' + (err as Error).message + ')');
              report?.unreadable.push({ userId, id: row.id as string });
            }
          }
          if (pe === undefined) skipped = true;
          else {
            const sealed = sealPeerEndpoints(tp, userId, row.id as string, pe);
            data = Object.assign({}, data);
            if (sealed != null) data[PEER_ENDPOINTS_ENC] = sealed; else delete data[PEER_ENDPOINTS_ENC];
            changed = true;
            if (report != null) report.peerEndpoints++;
          }
        }
        if (skipped) result.skipped++;
        if (changed) result.rows += upd.run(JSON.stringify(data), row.id, row.data).changes;
      }
    }).immediate());
    return result;
  }

  /** Counts per stored form in a user's database. */
  tokenStatusOfUser (udb: UserDbHandle): Array<{ k: string, n: number }> {
    return udb.db.prepare<{ k: string, n: number }>('SELECT CASE WHEN json_extract(data, \'$.token\') IS NOT NULL THEN \'clear\'' +
      ' WHEN json_extract(data, \'$.tokenHash\') IS NULL THEN \'none\' ELSE substr(json_extract(data, \'$.tokenHash\'), 1, 8) END AS k,' +
      ' COUNT(*) AS n FROM accesses GROUP BY 1').all();
  }

  /** Counts per stored form of `integrity` in a user's database (`k`: 'none', 'clear' or the key id). */
  integrityStatusOfUser (udb: UserDbHandle): Array<{ k: string, n: number }> {
    return udb.db.prepare<{ k: string, n: number }>('SELECT CASE WHEN json_extract(data, \'$.integrity\') IS NULL THEN \'none\'' +
      ' WHEN ' + CLEAR_INTEGRITY_SQL + ' THEN \'clear\' ELSE substr(json_extract(data, \'$.integrity\'), 8, 8) END AS k,' +
      ' COUNT(*) AS n FROM accesses GROUP BY 1').all();
  }

  /**
   * Counts per stored form of the peer endpoints in a user's database (`k`:
   * 'clear' when still in `clientData`, else the key id of the sealed value).
   */
  peerEndpointsStatusOfUser (udb: UserDbHandle): Array<{ k: string, n: number }> {
    const out = udb.db.prepare<{ k: string, n: number }>('SELECT substr(json_extract(data, \'$.' + PEER_ENDPOINTS_ENC + '\'), 8, 8) AS k,' +
      ' COUNT(*) AS n FROM accesses WHERE json_extract(data, \'$.' + PEER_ENDPOINTS_ENC + '\') IS NOT NULL GROUP BY 1').all();
    const clear = udb.db.prepare<DbRow>('SELECT * FROM accesses WHERE ' + CLEAR_PEER_ENDPOINTS_SQL).all()
      .filter((r: DbRow) => hasClearPeerEndpoint(JSON.parse(r.data as string).clientData)).length;
    if (clear > 0) out.push({ k: 'clear', n: clear });
    return out;
  }

  // ---- Tokens of deleted accesses ----

  /**
   * Drop the token (clear, hash and encrypted copy) of every deleted row, and
   * of every history row whose head is deleted, in a user's database, inside
   * the caller's write transaction. `modified` is untouched. While integrity
   * is active, a row whose stored integrity verifies on the row with its
   * token is re-hashed without it; any other value is kept as stored, for the
   * integrity check to report. While integrity is off, the stored integrity
   * is removed (it covered the token). Compare-and-set on the whole stored
   * data.
   *
   * `deletedAt` (a deletion): only the history rows of the heads that
   * deletion marked (`deleted = deletedAt`, read through the `deleted` and
   * `head_id` indexes; the heads lost their token in its update), not every
   * row of the database.
   */
  _dropTokensOfDeletedRowsSync (udb: UserDbHandle, deletedAt?: number): number {
    const userId = requireUserId(udb.userId);
    const holdsToken = '(json_extract(a.data, \'$.token\') IS NOT NULL' +
      ' OR json_extract(a.data, \'$.tokenHash\') IS NOT NULL OR json_extract(a.data, \'$.tokenEnc\') IS NOT NULL' +
      ' OR json_extract(a.data, \'$.' + PEER_ENDPOINTS_ENC + '\') IS NOT NULL)';
    const rows = deletedAt != null
      ? udb.db.prepare<DbRow>('SELECT a.* FROM accesses a WHERE a.head_id IN (SELECT d.id FROM accesses d WHERE d.deleted = ?' +
        ' AND d.head_id IS NULL) AND ' + holdsToken).all(deletedAt)
      : udb.db.prepare<DbRow>('SELECT a.* FROM accesses a WHERE ' + holdsToken +
        ' AND (a.deleted IS NOT NULL OR (a.head_id IS NOT NULL AND EXISTS (SELECT 1 FROM accesses d' +
        ' WHERE d.id = a.head_id AND d.deleted IS NOT NULL)))').all();
    const upd = udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ? AND data = ?');
    let count = 0;
    for (const row of rows) {
      const data: Record<string, unknown> = JSON.parse(row.data as string);
      const out: Record<string, unknown> = Object.assign({}, data);
      delete out.token;
      delete out.tokenHash;
      delete out.tokenEnc;
      // The peer endpoints go with the token (a deleted access calls no peer; not in the hash).
      delete out[PEER_ENDPOINTS_ENC];
      // Integrity off: the stored hash covers the token dropped here, it goes
      // (as the hash of the deletion record itself, see `delete`).
      if (!this.integrityAccesses.isActive) delete out.integrity;
      if (this.integrityAccesses.isActive && data.integrity != null) {
        let verifies = false;
        try {
          const withToken = this.rowToItem(row, userId);
          if (withToken?.integrity != null) {
            const check = Object.assign({}, withToken);
            this.integrityAccesses.set(check, true);
            verifies = check.integrity === withToken.integrity;
          }
        } catch (_e) {
          // the token does not open: the stored integrity cannot be verified, kept as stored
        }
        const without = verifies ? this.rowToItem(Object.assign({}, row, { data: JSON.stringify(out) }), userId) : null;
        if (without != null) {
          this.integrityAccesses.set(without, true);
          if (typeof without.integrity === 'string') out.integrity = this.tokenProtection.sealAccessIntegrity(userId, without.integrity);
        }
      }
      count += upd.run(JSON.stringify(out), row.id, row.data).changes;
    }
    if (count > 0) logger.info('access tokens at rest: token dropped from ' + count + ' deleted access rows of user ' + userId);
    return count;
  }

  /** `_dropTokensOfDeletedRowsSync` in its own write transaction. */
  async dropTokensOfDeletedRowsOfUser (udb: UserDbHandle): Promise<number> {
    let count = 0;
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => { count = this._dropTokensOfDeletedRowsSync(udb); }).immediate());
    return count;
  }

  applyDefaults (item: Partial<AccessItem>): AccessItem {
    // Peer endpoints a writer of an earlier version left in `clientData` (the
    // restore of its backup): moved out before the integrity is computed.
    const copy = withPeerEndpointsMovedOut(Object.assign({}, item) as AccessItem);
    copy.id = copy.id || generateId();
    // Only a live head gets a token: a deletion record or a history row
    // without one (dropped at deletion) is restored without one.
    if (!copy.token && copy.deleted == null && copy.headId == null) copy.token = secureToken();
    if (copy.deleted === undefined) copy.deleted = null;
    delete copy.apiEndpoint;
    if (this.integrityAccesses.isActive) {
      this.integrityAccesses.set(copy);
      assertIntegritySet(copy);
    }
    return copy;
  }

  /** See the PostgreSQL engine's `countHeld`: the same figure. */
  countHeld (userOrUserId: UserOrId, max: number, except: HeldExceptions): Promise<number> {
    return new Promise((resolve, reject) => {
      const callback = (err: Error | null, count?: number) => { if (err != null) reject(err); else resolve(count ?? 0); };
      this._userDbAnd(userOrUserId, callback, (udb) => {
        const row = udb.db.prepare<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM ${this.tableName}
           WHERE head_id IS NULL AND deleted IS NULL AND json_extract(data, '$.type') IN ('app', 'shared')
             AND json_type(data, ?) IS NULL
             AND NOT (json_extract(data, '$.type') = 'app' AND COALESCE(json_extract(data, '$.createdBy'), '') = ?
               AND substr(COALESCE(json_extract(data, '$.name'), ''), 1, length(?)) = ? AND json_type(data, ?) IS NULL)
           LIMIT ?)`).get(`$.clientData."${except.clientDataKey}"`, except.serverApps.createdBy,
          except.serverApps.namePrefix, except.serverApps.namePrefix, `$.clientData."${except.serverApps.unlessKey}"`, max + 1);
        callback(null, row?.cnt ?? 0);
      });
    });
  }

  /** Permission entries of the live accesses, against `cap`. */
  async permissionCounts (userOrUserId: UserOrId, cap: number): Promise<SizeFigure> {
    return await this._figureOf(userOrUserId, 'json_array_length(data, ?)', '$.permissions', cap);
  }

  generateToken (): string {
    return secureToken();
  }

  /** Query-shaped deletion lookup (accesses-specific; the base
   *  findDeletions keeps its deletedSince signature). */
  findDeletionRecords (userOrUserId: UserOrId, query: Record<string, unknown>, options: FindOptions, callback: Callback<Array<AccessItem | null>>): void {
    const q = Object.assign({}, query || {}, { deleted: { $ne: null } });
    this.findIncludingDeletionsAndVersions(userOrUserId, q, options, callback);
  }

  /**
   * Marks the matching accesses deleted. A deleted access never authenticates
   * and its token is never returned: the deletion record drops it, and so do
   * the history rows of the deleted accesses, in the same transaction (see
   * `_dropTokensOfDeletedRowsSync`). The integrity of each is computed on the
   * row without its token.
   */
  delete (userOrUserId: UserOrId, query: Record<string, unknown>, callback: Callback<{ modifiedCount: number; integrityRecomputed?: number }>): void {
    const now = timestamp.now();
    // The peer endpoints of a relationship go too: a deleted access calls no peer.
    const updateData: AccessUpdate = {
      $set: { deleted: now },
      $unset: { integrity: 1, token: 1, peerEndpoints: 1 }
    };

    if (!this.integrityAccesses.isActive) {
      this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.transaction(() => {
        const res = this._updateManySync(udb, query, updateData);
        this._dropTokensOfDeletedRowsSync(udb, now);
        return res;
      }).immediate());
      return;
    }

    const integrityBatchCode = Math.random();
    updateData.$set!.integrityBatchCode = integrityBatchCode;

    const updateIfNeeded = (access: AccessItem): AccessUpdate | null => {
      delete access.integrityBatchCode;
      const prev = access.integrity;
      this.integrityAccesses.set(access, true);
      if (prev === access.integrity) return null;
      return {
        $unset: { integrityBatchCode: 1 },
        $set: { integrity: access.integrity }
      };
    };

    // Batch-unset (statement 1) and the per-row recompute pass (statement 2)
    // run inside ONE better-sqlite3 transaction so a concurrent integrity scan
    // never sees a soft-deleted row while its hash is transiently absent.
    // The tx body must be synchronous, hence the *Sync cores.
    this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.transaction(() => {
      const res = this._updateManySync(udb, query, updateData);
      const res2 = this._findAndUpdateIfNeededSync(udb, { integrityBatchCode }, {}, updateIfNeeded);
      this._dropTokensOfDeletedRowsSync(udb, now);
      return { modifiedCount: res.modifiedCount, integrityRecomputed: res2.count };
    }).immediate());
  }

  /**
   * In-place update (no history version). Unlike `updateVersioned`, it does
   * not check `name` / `type` / `deviceName` against the other live accesses
   * (PostgreSQL's unique index would refuse a duplicate): renames go through
   * `updateVersioned` (`accesses.update`); no caller of this method changes
   * these fields.
   */
  updateOne (userOrUserId: UserOrId, query: Record<string, unknown>, update: AccessUpdate, callback: Callback<AccessItem | null>): void {
    if (update.modified == null) return this.findOneAndUpdate(userOrUserId, query, update, callback);
    if (!this.integrityAccesses.isActive) return this.findOneAndUpdate(userOrUserId, query, clearingIntegrity(update), callback);
    if (update.integrity == null && update.$set?.integrity == null) {
      if (!update.$unset) update.$unset = {};
      update.$unset.integrity = 1;
    }
    // Statement 1 (apply fields + unset integrity) and statement 2 (recompute +
    // set integrity) run inside ONE better-sqlite3 transaction so a concurrent
    // integrity scan never observes the row while its hash is transiently
    // absent. The tx body must be synchronous.
    this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.transaction(() => this._updateWithIntegritySync(udb, query, update)).immediate());
  }

  /** The two statements of `updateOne`, inside a transaction. */
  protected _updateWithIntegritySync (udb: Parameters<AccessesSQLite['_findOneAndUpdateSync']>[0], query: Record<string, unknown>, update: AccessUpdate): AccessItem | null {
    const accessData = this._findOneAndUpdateSync(udb, query, update);
    if (accessData?.id == null) return accessData ?? null;
    const before = accessData.integrity;
    this.integrityAccesses.set(accessData, true);
    if (before !== accessData.integrity) {
      return this._findOneAndUpdateSync(udb, { id: accessData.id }, { integrity: accessData.integrity });
    }
    return accessData;
  }

  /**
   * The versioned update of a live access: the row as it stands is copied to
   * a history row and updated (`update` carries the new `serial` and the
   * modification stamps), both or none, only while it is at `serial` (null:
   * never updated). Answers the updated row, or null with nothing written:
   * the access is gone, or at another serial. One BEGIN IMMEDIATE
   * transaction: the write lock is held from the read on. An update that
   * gives the access the name, type and device name of another live access
   * is refused with the duplicate error of `insertOne`, nothing written. An
   * update that leaves these three as they are is not checked: an access
   * already sharing them with another (written before this check) can still
   * be updated.
   */
  updateVersioned (userOrUserId: UserOrId, target: { id: string, serial: number | null }, update: AccessUpdate, callback: Callback<AccessItem | null>): void {
    const nameKeyChanged = (before: AccessItem, after: AccessItem): boolean => (['name', 'type', 'deviceName'] as const)
      .some((key) => (before[key] ?? null) !== (after[key] ?? null));
    this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.transaction(() => {
      const { sql: where, params } = this.buildWhere({ id: target.id, serial: target.serial, deleted: null, headId: null }, udb.userId);
      const row = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} ${where}`.trim()).get(...params);
      const head = row == null ? null : this.rowToItem(row, udb.userId);
      if (head == null) return null;
      this._insertOneSync(udb, historyRowOf(head, target.id));
      const updated = this.integrityAccesses.isActive
        ? this._updateWithIntegritySync(udb, { id: target.id }, update)
        : this._findOneAndUpdateSync(udb, { id: target.id }, clearingIntegrity(update));
      // Thrown inside the transaction: the history row and the update roll back.
      if (updated != null && nameKeyChanged(head, updated)) this._refuseDuplicateLiveSync(udb, updated, null);
      return updated;
    }).immediate());
  }

  /**
   * Throws the duplicate error PG's unique indexes would give when another
   * live head access (not `item.id`) has the token (keyed hash `tokenHash`,
   * when given) or the name, type and device name of `item`. Inside the
   * caller's write transaction.
   */
  protected _refuseDuplicateLiveSync (udb: { db: SqliteDb, userId?: string | null }, item: Partial<AccessItem>, tokenHash: string | null): void {
    const { sql: where, params } = this.buildWhere({ deleted: null, headId: null }, udb.userId);
    const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} ${where}`.trim()).all(...params);
    for (const row of rows) {
      const ex = Object.assign(JSON.parse(row.data || '{}'), { id: row.id }) as AccessItem & { tokenHash?: string };
      if (ex.id === item.id) continue; // the row itself
      const sameToken = ex.token != null ? ex.token === item.token : (ex.tokenHash != null && ex.tokenHash === tokenHash);
      if (tokenHash != null && sameToken) {
        throw duplicateIndexError(['token'], { token: '(hidden)' });
      }
      if (ex.name != null && ex.type != null &&
          ex.name === item.name &&
          ex.type === item.type &&
          (ex.deviceName ?? null) === (item.deviceName ?? null)) {
        throw duplicateIndexError(['name', 'type', 'deviceName'], {
          name: item.name, type: item.type, deviceName: item.deviceName ?? null
        });
      }
    }
  }

  async findHistory (userOrUserId: UserOrId, baseId: string): Promise<AccessItem[]> {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const udb = await UserBaseStorageDb.forUser(userId);
    await udb.ensureTable(this.tableName, { withDeleted: this.hasDeletedCol, withHeadId: this.hasHeadIdCol });
    await this.onUserDbReady(udb);
    const rows = udb.db.prepare(
      `SELECT * FROM ${this.tableName} WHERE head_id = ? ORDER BY json_extract(data, '$.modified') ASC`
    ).all(baseId);
    return rows.map((r: DbRow) => this.rowToItem(r, userId)).filter((x: AccessItem | null): x is AccessItem => x != null);
  }

  snapshotHead (userOrUserId: UserOrId, baseId: string, callback: Callback<void>): void {
    this.findOne(userOrUserId, { id: baseId }, null, (err: Error | null, head?: AccessItem | null) => {
      if (err) return callback(err);
      if (head == null) return callback(new Error('snapshotHead: no live head row for access id ' + JSON.stringify(baseId)));
      this.insertOne(userOrUserId, historyRowOf(head, baseId), (err2: Error | null) => callback(err2 || null));
    });
  }

  /**
   * One-time upgrade pass: re-hash the rows whose stored form differs from
   * the wire form (updated accesses, their history rows and deletion
   * records) so their `integrity` verifies on what the API returns. A row is
   * rewritten only when its stored value is the hash of the row itself (the
   * previous computation): any other value is left for the integrity check
   * to report, never replaced. Idempotent: a second run rewrites nothing.
   * Walks every user directory (the users index may lack some).
   */
  async recomputeIntegrityOfVersionedRows (): Promise<RecomputeResult> {
    const result: RecomputeResult = { scanned: 0, rewritten: 0, unverified: 0, failedUsers: 0 };
    if (!this.integrityAccesses.isActive) return result;
    const rowForm = this.integrityAccesses.rowFormHash;
    if (typeof rowForm !== 'function') {
      // Without the previous hash a row cannot be checked before it is
      // rewritten: refuse rather than bless a value nobody verified.
      throw new Error('access integrity recompute needs integrityAccesses.rowFormHash');
    }
    const failed: string[] = [];
    for (const userId of await _internals.userLocalDirectory.listUserIds() as string[]) {
      if (!fs.existsSync(UserBaseStorageDb.existingPathForUser(userId))) continue;
      try {
        const udb: { db: SqliteDb } = await UserBaseStorageDb.forUser(userId);
        const hasTable = udb.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get(this.tableName) != null;
        if (!hasTable) continue;
        await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
          const rows = udb.db.prepare<DbRow>(`SELECT * FROM ${this.tableName} WHERE ${VERSIONED_ROWS_WHERE}`).all();
          const write = udb.db.prepare(`UPDATE ${this.tableName} SET data = json_set(data, '$.integrity', ?)` +
            ' WHERE id = ? AND json_extract(data, \'$.integrity\') = ?');
          for (const row of rows) {
            const item = this.rowToItem(row, userId);
            if (item == null || item.integrity == null) continue;
            result.scanned++;
            const stored = item.integrity;
            this.integrityAccesses.set(item, true);
            if (item.integrity === stored) continue;
            // `set()` replaced `item.integrity`; the row-form hash is still the
            // hash of the row, as `stableRepresentation.access.hash` deletes
            // `integrity` before stringifying.
            if (rowForm(item) !== stored) {
              result.unverified++;
              continue;
            }
            // Compare-and-set on the stored (raw) value, clear or sealed; the new value written sealed.
            const raw = JSON.parse(row.data as string).integrity;
            result.rewritten += write.run(this.tokenProtection.sealAccessIntegrity(userId, item.integrity as string), row.id, raw).changes;
          }
        }).immediate());
      } catch (err) {
        result.failedUsers++;
        failed.push(userId);
        logger.error('access integrity recompute failed for user ' + userId + ': ' + (err as Error).message);
      }
    }
    logger.info('access integrity recompute: ' + result.scanned + ' versioned rows scanned, ' +
      result.rewritten + ' rewritten, ' + result.unverified + ' left as stored (not the previous row hash)' +
      (result.failedUsers > 0 ? ', ' + result.failedUsers + ' user databases failed' : ''));
    if (failed.length > 0) {
      logger.warn('access integrity recompute: the pass runs again at every start until every user database' +
        ' succeeds; failed: ' + failed.slice(0, MAX_FAILED_USERS_LISTED).join(', ') +
        (failed.length > MAX_FAILED_USERS_LISTED ? ' and ' + (failed.length - MAX_FAILED_USERS_LISTED) + ' more' : ''));
    }
    return result;
  }

  insertMany (userOrUserId: UserOrId, accesses: Array<Partial<AccessItem>>, callback: Callback<void>): void {
    const prepared = accesses.map((a) => {
      if (a.deleted === undefined) return Object.assign({ deleted: null }, a);
      return a;
    });
    // The base `insertMany` is `importAll`: the rows only, without the token
    // drop of a restore (see `importAll` below).
    super.importAll(userOrUserId, prepared, callback);
  }

  /**
   * Each live head row is checked as `insertOne` checks it (token, then name,
   * type and device name), against what is stored and the rows imported
   * before it, as PostgreSQL's unique indexes do for its batch insert. The
   * stored live rows are read once, into maps of their unique keys, which
   * each imported row then joins: linear in the rows (not a read of every
   * stored row per imported one), and the insert statement prepared once.
   */
  protected _importAllSync (udb: UserDbHandle, items: Array<Partial<AccessItem>>): void {
    // Unique key -> id of the live head row holding it.
    const tokens = new Map<string, string>();
    const tokenHashes = new Map<string, string>();
    const names = new Map<string, string>();
    const nameKey = (a: Partial<AccessItem>): string | null =>
      a.name != null && a.type != null ? JSON.stringify([a.name, a.type, a.deviceName ?? null]) : null;
    const { sql: where, params } = this.buildWhere({ deleted: null, headId: null }, udb.userId);
    for (const row of udb.db.prepare<DbRow>(`SELECT id, data FROM ${this.tableName} ${where}`.trim()).all(...params)) {
      const ex = JSON.parse(row.data || '{}') as AccessItem & { tokenHash?: string };
      // As `_refuseDuplicateLiveSync`: the clear token when stored, else its keyed hash.
      if (ex.token != null) tokens.set(ex.token, row.id);
      else if (ex.tokenHash != null) tokenHashes.set(ex.tokenHash, row.id);
      const key = nameKey(ex);
      if (key != null) names.set(key, row.id);
    }
    for (const item of items) {
      const prepared = this.applyDefaults(item);
      if (prepared.headId != null || prepared.deleted != null) continue;
      const id = prepared.id as string;
      if (prepared.token != null) {
        const hash = this.tokenProtection.hashAccessToken(udb.userId as string, prepared.token);
        const holder = tokens.get(prepared.token) ?? tokenHashes.get(hash);
        if (holder != null && holder !== id) throw duplicateIndexError(['token'], { token: '(hidden)' });
        tokens.set(prepared.token, id);
        tokenHashes.set(hash, id);
      }
      const key = nameKey(prepared);
      if (key != null) {
        const holder = names.get(key);
        if (holder != null && holder !== id) {
          throw duplicateIndexError(['name', 'type', 'deviceName'], {
            name: prepared.name, type: prepared.type, deviceName: prepared.deviceName ?? null
          });
        }
        names.set(key, id);
      }
    }
    super._importAllSync(udb, items);
  }

  /**
   * A restore: a backup taken before deleted accesses dropped their token
   * still carries it on deletion records and their history rows; it goes
   * after the import, as at deletion.
   */
  importAll (userOrUserId: UserOrId, items: Array<Partial<AccessItem>>, callback: Callback<void>): void {
    super.importAll(userOrUserId, items, (err: Error | null) => {
      if (err || !items || items.length === 0) return callback(err);
      this._userDbAndWrite(userOrUserId, callback, (udb) => udb.db.transaction(() => {
        this._dropTokensOfDeletedRowsSync(udb);
        return undefined;
      }).immediate());
    });
  }

  /**
   * Override `insertOne` to enforce the same uniqueness invariants the PG
   * engine gets from UNIQUE INDEX `idx_access_token_hash` + `idx_access_name_type_deviceName`
   * (both `WHERE deleted IS NULL AND head_id IS NULL`). SQLite stores access fields inside a
   * JSON `data` TEXT column, so we can't lean on a SQLite-side UNIQUE
   * constraint; check at the JS layer before INSERT and throw an error
   * shaped like PG's so api-server's `err.isDuplicateIndex('token')` /
   * `'name'` / `'type'` / `'deviceName'` branches keep matching.
   */
  insertOne (userOrUserId: UserOrId, item: Partial<AccessItem>, callback: Callback<AccessItem | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const prepared = this.applyDefaults(Object.assign({ deleted: null }, item));
    // Versioned snapshots (headId != null) bypass the uniqueness check:
    // PG's unique indexes have the predicate `WHERE deleted IS NULL AND
    // head_id IS NULL`, so multiple snapshots sharing token/name with a
    // live head are allowed there too.
    if (prepared.headId != null) {
      return super.insertOne(userId, prepared, callback);
    }
    // Check and insert in one write transaction (BEGIN IMMEDIATE): as two
    // steps, two concurrent inserts (two logins for the same app, in this
    // process or another) could both pass the check.
    const duplicateAwareCallback: Callback<AccessItem | null> = (err, result) => {
      if (err != null) decorateSQLiteDuplicateError(err);
      callback(err, result);
    };
    // Compared on the stored form: the keyed hash of the token, no envelope opened.
    const preparedHash = prepared.token != null ? this.tokenProtection.hashAccessToken(userId, prepared.token) : null;
    this._userDbAndWrite(userId, duplicateAwareCallback, (udb) => udb.db.transaction(() => {
      this._refuseDuplicateLiveSync(udb, prepared, preparedHash);
      return this._insertOneSync(udb, prepared);
    }).immediate());
  }
}

/** The history row of a live access: the row as it stands, under its own id. */
function historyRowOf (head: AccessItem, baseId: string): AccessItem {
  const row: AccessItem = Object.assign({}, head);
  row.id = generateId();
  row.headId = baseId;
  delete row.integrity;
  delete row.apiEndpoint;
  return row;
}

/**
 * An update written while access integrity is off: it removes the stored
 * hash, which no longer matches the row (computed while integrity was on).
 * Integrity turned on again then finds the row without a hash, as any access
 * written while it was off, not a mismatch.
 */
function clearingIntegrity (update: AccessUpdate): AccessUpdate {
  delete update.integrity;
  if (update.$set != null) delete update.$set.integrity;
  update.$unset = Object.assign({}, update.$unset, { integrity: 1 });
  return update;
}

/**
 * Build a duplicate-key error that mimics the shape attached by
 * `DatabasePG.handleDuplicateError`. The api-server methods only call
 * `err.isDuplicateIndex(key)` (not `err.code`), so a thin shim is enough.
 */
function duplicateIndexError (constraintKeys: string[], data: Record<string, unknown>): Error & { isDuplicate: boolean; duplicateKeys: string[]; data: Record<string, unknown>; isDuplicateIndex: (key: string) => boolean } {
  const err = new Error('duplicate key') as Error & { isDuplicate: boolean; duplicateKeys: string[]; data: Record<string, unknown>; isDuplicateIndex: (key: string) => boolean };
  err.isDuplicate = true;
  err.duplicateKeys = constraintKeys;
  err.data = data;
  err.isDuplicateIndex = (key: string): boolean => {
    return constraintKeys.includes(key);
  };
  return err;
}

/**
 * Run `recomputeIntegrityOfVersionedRows` once per users base directory: the
 * SQLite engine has no schema-migration runner, so a marker file records that
 * it completed (written only when every user database was processed; a
 * failure is retried at the next start). Returns null when skipped: marker
 * present, integrity inactive, or the users directory not initialised in this
 * process (the supervisor: its workers and the admin tools run it).
 */
async function recomputeAccessesIntegrityOnce (accesses: AccessesSQLite): Promise<RecomputeResult | null> {
  if (!accesses.integrityAccesses.isActive) return null;
  let basePath: string;
  try {
    basePath = _internals.userLocalDirectory.getBasePath();
  } catch (_e) {
    return null;
  }
  const marker = path.join(basePath, INTEGRITY_WIRE_FORM_MARKER);
  if (fs.existsSync(marker)) return null;
  const result = await accesses.recomputeIntegrityOfVersionedRows();
  if (result.failedUsers === 0) {
    fs.writeFileSync(marker, 'DO NOT DELETE THIS FILE - IT RECORDS THAT THE ACCESS INTEGRITY RECOMPUTE COMPLETED');
  }
  return result;
}

/**
 * After a conversion, rewrite the database file so the clear values left in
 * free pages and in the write-ahead log are gone. Never fails the caller: a
 * busy database keeps them until its next VACUUM (see the operator notes).
 */
function vacuumQuietly (db: SqliteDb, what: string): void {
  try {
    db.prepare('VACUUM').run();
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run();
  } catch (err) {
    logger.warn('access tokens at rest: VACUUM of ' + what + ' skipped: ' + (err as Error).message);
  }
}

/** Written in the users base directory once every user database was converted; holds the key id. */
const TOKEN_PROTECTED_MARKER = 'accesses-token-protected.done';

type UserDbVisitor = (udb: UserDbHandle, userId: string) => Promise<void>;

/** Visit every user database holding an accesses table; returns the users whose visit failed. */
async function eachUserAccessesDb (visit: UserDbVisitor): Promise<string[]> {
  return await eachUserDbWithTable('accesses', visit);
}

/** Visit every user database holding `table`; returns the users whose visit failed. */
async function eachUserDbWithTable (table: string, visit: UserDbVisitor): Promise<string[]> {
  const failed: string[] = [];
  for (const userId of await _internals.userLocalDirectory.listUserIds() as string[]) {
    if (!fs.existsSync(UserBaseStorageDb.existingPathForUser(userId))) continue;
    try {
      const udb: UserDbHandle = await UserBaseStorageDb.forUser(userId);
      const hasTable = udb.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get(table) != null;
      if (!hasTable) continue;
      await visit(udb, userId);
    } catch (err) {
      if ((err as Error).name === 'ForeignTokenKeyError') throw err;
      failed.push(userId);
      logger.error('access tokens at rest: user ' + userId + ' failed: ' + (err as Error).message);
    }
  }
  return failed;
}

/**
 * Written in the users base directory by `bin/access-tokens.js unprotect`;
 * removed by the conversion pass of the start (`protectTokensAtRest`). While
 * it is there, no other process converts rows (see `tokensUnprotected`).
 */
const TOKEN_UNPROTECTED_MARKER = 'accesses-token-unprotected';

/**
 * The users base directory, also in a process that did not initialise the
 * users directory yet (the engine configuration names it); null when unknown.
 */
function usersBasePath (): string | null {
  try {
    return _internals.userLocalDirectory.getBasePath();
  } catch (_e) {
    const configured = (_internals.config as { path?: unknown } | undefined)?.path;
    return typeof configured === 'string' && configured !== '' && configured !== 'REPLACE ME' ? configured : null;
  }
}

function tokenMarkerPath (): string | null {
  const base = usersBasePath();
  return base == null ? null : path.join(base, TOKEN_PROTECTED_MARKER);
}

function unprotectedMarkerPath (): string | null {
  const base = usersBasePath();
  return base == null ? null : path.join(base, TOKEN_UNPROTECTED_MARKER);
}

/**
 * Whether `unprotect` ran and no start converted the rows since: tools and
 * first uses then leave the rows in clear (for the previous image).
 */
function tokensUnprotected (): boolean {
  const marker = unprotectedMarkerPath();
  return marker != null && fs.existsSync(marker);
}

function writeUnprotectedMarker (): void {
  const marker = unprotectedMarkerPath();
  if (marker == null) throw new Error('access tokens at rest: the users directory is unknown, cannot record the rollback');
  fs.writeFileSync(marker, 'DO NOT DELETE THIS FILE BEFORE STARTING THE PREVIOUS IMAGE - IT KEEPS THE TOKENS IN CLEAR FOR A ROLLBACK\n');
}

function removeUnprotectedMarker (): void {
  const marker = unprotectedMarkerPath();
  if (marker != null) fs.rmSync(marker, { force: true });
}

/**
 * The walk the marker's first line records after the key id. `v4`: tokens
 * protected, `integrity` sealed, deleted accesses without their token, the
 * peer endpoints of consent relationships moved out of `clientData` (sealed,
 * bound to their access row: values of the first sealed form rebound), the
 * webhook signing secrets sealed.
 * A marker without it (written by an earlier build) is a walk to do again, not
 * a marker of another key.
 */
const TOKEN_WALK_VERSION = 'v4';

/** Whether the walk of this version completed under key `kid` (its marker). */
function currentWalkDone (kid: string): boolean {
  const line = tokenMarkerLine();
  return line != null && line[0] === kid && line[1] === TOKEN_WALK_VERSION;
}

/** The first line of the marker: `[kid, walk version]`, null when no walk completed. */
function tokenMarkerLine (): [string, string | null] | null {
  const marker = tokenMarkerPath();
  if (marker == null || !fs.existsSync(marker)) return null;
  const parts = fs.readFileSync(marker, 'utf8').split('\n')[0].trim().split(/\s+/);
  return [parts[0], parts[1] ?? null];
}

/** The key id recorded by the last complete walk, null when none completed. */
function tokenMarkerKid (): string | null {
  return tokenMarkerLine()?.[0] ?? null;
}

/** The walk version recorded with the key id (null: an earlier walk, or none). */
function tokenMarkerVersion (): string | null {
  return tokenMarkerLine()?.[1] ?? null;
}

function writeTokenMarker (kid: string, version: string | null = TOKEN_WALK_VERSION): void {
  const marker = tokenMarkerPath();
  if (marker == null) return;
  fs.writeFileSync(marker, kid + (version != null ? ' ' + version : '') +
    '\nDO NOT DELETE THIS FILE - IT RECORDS THAT THE ACCESS TOKENS ARE PROTECTED AT REST UNDER THIS KEY ID\n');
}

function removeTokenMarker (): void {
  const marker = tokenMarkerPath();
  if (marker != null) fs.rmSync(marker, { force: true });
}

/**
 * Convert every user database once (the marker file records the walk, with
 * the key id and the walk version): tokens and `integrity` in clear are
 * protected, deleted accesses and the history rows of deleted accesses drop
 * their token. Refused when the marker or a database is under another key. A
 * database the walk misses is converted at its first use (`onUserDbReady`),
 * tokens, `integrity` and peer endpoints only: the token of a deleted access is left until
 * the next walk (`bin/hfs-author-scrub.js`, run before the first start, still
 * maps it). Returns null when skipped (marker of this walk for this key).
 */
async function protectAccessTokensOnce (
  accesses: AccessesSQLite, alsoConvert?: { table: string; visit: (udb: UserDbHandle) => Promise<number> }
): Promise<{ rows: number; deletedTokens: number; failedUsers: number; also: number; peerEndpointsRebound: number } | null> {
  const markerKid = tokenMarkerKid();
  if (markerKid === accesses.tokenProtection.kid && tokenMarkerVersion() === TOKEN_WALK_VERSION) return null;
  if (markerKid != null && markerKid !== accesses.tokenProtection.kid) throw foreignKeyError('access rows (walk marker under key id ' + markerKid + ')');
  let rows = 0;
  let deletedTokens = 0;
  let also = 0;
  let peerEndpointsRebound = 0;
  const failed = await eachUserAccessesDb(async (udb, userId) => {
    const n = await accesses.protectClearRowsOfUser(udb);
    const d = await accesses.dropTokensOfDeletedRowsOfUser(udb);
    peerEndpointsRebound += await accesses.rebindPeerEndpointsOfUser(udb);
    rows += n;
    deletedTokens += d;
    if (n > 0 || d > 0) vacuumQuietly(udb.db, 'user ' + userId);
  });
  // The other stored values the walk converts (webhook secrets), in every database holding their table.
  if (alsoConvert != null) {
    failed.push(...await eachUserDbWithTable(alsoConvert.table, async (udb, userId) => {
      const o = await alsoConvert.visit(udb);
      also += o;
      if (o > 0) vacuumQuietly(udb.db, 'user ' + userId);
    }));
  }
  if (failed.length === 0) writeTokenMarker(accesses.tokenProtection.kid);
  else {
    logger.warn('access tokens at rest: the walk runs again at every start until every user database succeeds; failed: ' +
      failed.slice(0, MAX_FAILED_USERS_LISTED).join(', ') + (failed.length > MAX_FAILED_USERS_LISTED ? ' and ' + (failed.length - MAX_FAILED_USERS_LISTED) + ' more' : ''));
  }
  return { rows, deletedTokens, failedUsers: failed.length, also, peerEndpointsRebound };
}

export {
  AccessesSQLite, duplicateIndexError, recomputeAccessesIntegrityOnce, INTEGRITY_WIRE_FORM_MARKER,
  TOKEN_PROTECTED_MARKER, protectAccessTokensOnce, eachUserAccessesDb, eachUserDbWithTable, tokenMarkerKid, tokenMarkerVersion, writeTokenMarker, removeTokenMarker,
  TOKEN_WALK_VERSION,
  TOKEN_UNPROTECTED_MARKER, tokensUnprotected, writeUnprotectedMarker, removeUnprotectedMarker,
  vacuumQuietly
};
