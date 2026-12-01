/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, Query, UpdateData } from 'storages/interfaces/_shared/types.ts';
import type { StoredWebhook } from 'storages/interfaces/_shared/domain.ts';
import type { PgDbLike } from './BaseStoragePG.ts';
import type { TokenProtection } from '../../../../interfaces/_shared/tokenProtection.ts';
import { SEALED_PREFIX } from '../../../../interfaces/_shared/tokenProtection.ts';
import {
  sealWebhookSecret, withOpenedWebhookSecret, refuseWebhookSecretCondition, webhookSecretContext, withoutReadMarker
} from '../../../../interfaces/_shared/webhookSecret.ts';
import { checkedColumn } from '../columnNames.ts';
const require = createRequire(import.meta.url);

const { BaseStoragePG } = require('./BaseStoragePG.ts') as typeof import('./BaseStoragePG.ts');
const { createId: generateId } = require('@paralleldrive/cuid2');
const timestamp = require('unix-timestamp');
const { _internals } = require('../_internals.ts');

const logger = _internals.lazyLogger('storage:webhooks-pg');

/** Rows read per round trip by the passes (keyset on the primary key). */
const BATCH_SIZE = 1000;
const CLEAR_SECRET_WHERE = 'secret IS NOT NULL AND secret NOT LIKE \'sealed:%\'';
const SEALED_SECRET_WHERE = 'secret LIKE \'sealed:%\'';

type PassResult = { rows: number; skipped: number };
type SealStatus = { clear: number; sealedCurrentKey: number; sealedOtherKeys: Record<string, number> };
type Row = Record<string, unknown>;

/**
 * PostgreSQL persistence for webhooks. The signing secret is stored sealed
 * (see `interfaces/_shared/webhookSecret.ts`); the item above carries it clear.
 */
class WebhooksPG extends BaseStoragePG<StoredWebhook> {
  tokenProtection: TokenProtection;

  constructor (db: PgDbLike, tokenProtection: TokenProtection) {
    super(db);
    this.tableName = 'webhooks';
    this.hasDeletedCol = true;
    this.hasHeadIdCol = false;
    this.jsonbColumns = new Set(['scopes']); // named-scope map stored as JSONB
    if (tokenProtection == null) {
      throw new Error('WebhooksPG requires a tokenProtection ref (signing secrets are never stored in clear)');
    }
    this.tokenProtection = tokenProtection;
  }

  applyDefaults (item: Partial<StoredWebhook>): StoredWebhook {
    const copy = Object.assign({}, item) as StoredWebhook;
    copy.id = copy.id || generateId();
    if (copy.deleted === undefined) copy.deleted = null;
    return copy;
  }

  toStorageItem (userId: string, item: StoredWebhook): StoredWebhook {
    item = withoutReadMarker(item);
    if (typeof item.secret !== 'string') return item;
    return Object.assign({}, item, { secret: sealWebhookSecret(this.tokenProtection, userId, item.secret) });
  }

  rowToItem (row: Row): StoredWebhook | null {
    const item = super.rowToItem(row);
    if (item == null) return item;
    return withOpenedWebhookSecret(this.tokenProtection, row.user_id, item, logger);
  }

  buildWhere (userId: string, query: Query, startIdx: number = 1): { text: string, params: unknown[], nextIdx: number } {
    refuseWebhookSecretCondition(query);
    return super.buildWhere(userId, query, startIdx);
  }

  /** The update with a written secret sealed (plain or in `$set`). */
  protectUpdate (userId: string, update: UpdateData): UpdateData {
    if (update == null) return update;
    const u = update as Record<string, unknown> & { $set?: Record<string, unknown> };
    const plain = typeof u.secret === 'string';
    const inSet = typeof u.$set?.secret === 'string';
    const marker = 'secretUnreadable' in u || (u.$set != null && 'secretUnreadable' in u.$set);
    if (!plain && !inSet && !marker) return update;
    const out: Record<string, unknown> = Object.assign({}, u);
    // The read-time marker is never a column.
    delete out.secretUnreadable;
    if (u.$set != null && 'secretUnreadable' in u.$set) out.$set = withoutReadMarker(u.$set);
    if (plain) out.secret = sealWebhookSecret(this.tokenProtection, userId, u.secret);
    if (inSet) out.$set = Object.assign({}, out.$set, { secret: sealWebhookSecret(this.tokenProtection, userId, u.$set!.secret) });
    return out as UpdateData;
  }

  _findOneAndUpdateOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<StoredWebhook | null>): void {
    let update: UpdateData;
    try {
      update = this.protectUpdate(this.getUserIdFromUserOrUserId(userOrUserId), updatedData);
    } catch (err) {
      return callback(err as Error);
    }
    super._findOneAndUpdateOn(queryable, userOrUserId, query, update, callback);
  }

  _updateManyOn (queryable: PgDbLike, userOrUserId: UserOrId, query: Query, updatedData: UpdateData, callback: Callback<{ modifiedCount: number }>): void {
    let update: UpdateData;
    try {
      update = this.protectUpdate(this.getUserIdFromUserOrUserId(userOrUserId), updatedData);
    } catch (err) {
      return callback(err as Error);
    }
    super._updateManyOn(queryable, userOrUserId, query, update, callback);
  }

  delete (userOrUserId: UserOrId, query: Query, callback: Callback<{ modifiedCount: number }>): void {
    this.updateMany(userOrUserId, query, {
      $set: { deleted: timestamp.now() },
      $unset: {
        accessId: 1,
        url: 1,
        state: 1,
        runCount: 1,
        failCount: 1,
        lastRun: 1,
        runs: 1,
        currentRetries: 1,
        maxRetries: 1,
        minIntervalMs: 1,
        created: 1,
        createdBy: 1,
        modified: 1,
        modifiedBy: 1,
        scopes: 1,
        secret: 1
      }
    }, callback);
  }

  insertOne (userOrUserId: UserOrId, item: Partial<StoredWebhook>, callback: Callback<StoredWebhook | null>, _options?: unknown): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const prepared = this.toStorageItem(userId, this.applyDefaults(item));

    const cols: string[] = ['user_id'];
    const vals: unknown[] = [userId];
    const placeholders: string[] = ['$1'];
    let idx = 2;

    try {
      for (const [prop, val] of Object.entries(prepared)) {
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
    this.db.query(sql, vals)
      .then((res: { rows: Array<Record<string, unknown>> }) => {
        const result = this.rowToItem(res.rows[0])!; // RETURNING * always yields the inserted row
        delete result.deleted;
        callback(null, result);
      })
      .catch((err: Error) => {
        const { DatabasePG } = require('../DatabasePG.ts');
        DatabasePG.handleDuplicateError(err);
        callback(err);
      });
  }

  // ---- The passes of `bin/access-tokens.js` and the conversion ----

  /** Visit, in batches (keyset on the primary key), the rows matching `where` (no parameter). */
  async _eachSecretRow (where: string, visit: (row: Row) => Promise<number>): Promise<PassResult> {
    const result: PassResult = { rows: 0, skipped: 0 };
    let after: [string, string] | null = null;
    for (;;) {
      const res: { rows: Row[] } = await this.db.query(
        'SELECT user_id, id, secret FROM webhooks WHERE (' + where + ')' +
        (after != null ? ' AND (user_id, id) > ($2, $3)' : '') + ' ORDER BY user_id, id LIMIT $1',
        after != null ? [BATCH_SIZE, after[0], after[1]] : [BATCH_SIZE]);
      for (const row of res.rows) {
        const n = await visit(row);
        if (n > 0) result.rows += n; else result.skipped++;
      }
      if (res.rows.length < BATCH_SIZE) break;
      const last = res.rows[res.rows.length - 1];
      after = [last.user_id as string, last.id as string];
    }
    return result;
  }

  async _setSecret (row: Row, value: string): Promise<number> {
    const upd = await this.db.query('UPDATE webhooks SET secret = $1 WHERE user_id = $2 AND id = $3 AND secret = $4',
      [value, row.user_id, row.id, row.secret]);
    return upd.rowCount;
  }

  /** Whether a secret is still stored in clear (the webhooks table is small: a scan). */
  async hasClearSecrets (): Promise<boolean> {
    const res = await this.db.query('SELECT 1 FROM webhooks WHERE ' + CLEAR_SECRET_WHERE + ' LIMIT 1');
    return res.rows.length > 0;
  }

  /** Seal every secret still stored in clear (compare-and-set per row). Idempotent. */
  async protectClearSecrets (): Promise<PassResult> {
    const res = await this._eachSecretRow(CLEAR_SECRET_WHERE, async (row) =>
      await this._setSecret(row, this.tokenProtection.sealSecret(webhookSecretContext(row.user_id as string), row.secret as string)));
    if (res.rows > 0) logger.info('webhook secrets at rest: ' + res.rows + ' secrets sealed');
    return res;
  }

  /** Rollback aid: write the clear secrets back; one that does not open is left sealed and listed. */
  async unprotectSecrets (): Promise<PassResult & { unreadable: Array<{ userId: string; id: string }> }> {
    const unreadable: Array<{ userId: string; id: string }> = [];
    const res = await this._eachSecretRow(SEALED_SECRET_WHERE, async (row) => {
      let clear: string;
      try {
        clear = this.tokenProtection.openSecret(webhookSecretContext(row.user_id as string), row.secret as string);
      } catch (err) {
        logger.error('webhook secrets at rest: webhook ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(row.user_id) +
          ': secret unreadable, left sealed (' + (err as Error).message + ')');
        unreadable.push({ userId: row.user_id as string, id: row.id as string });
        return 0;
      }
      return await this._setSecret(row, clear);
    });
    return Object.assign(res, { unreadable });
  }

  /** Re-seal under the configured key the secrets sealed under one of `previous`; one that does not open is left and listed. */
  async rekeySecrets (previous: TokenProtection[]): Promise<PassResult & { unreadable: Array<{ userId: string; id: string }> }> {
    const unreadable: Array<{ userId: string; id: string }> = [];
    const res = await this._eachSecretRow(SEALED_SECRET_WHERE, async (row) => {
      const stored = row.secret as string;
      if (this.tokenProtection.ownsSealed(stored)) return 0;
      const from = previous.find((p) => p.ownsSealed(stored));
      if (from == null) return 0;
      const ctx = webhookSecretContext(row.user_id as string);
      let clear: string;
      try {
        clear = from.openSecret(ctx, stored);
      } catch (err) {
        logger.error('webhook secrets at rest: rekey: webhook ' + JSON.stringify(row.id) + ' of user ' + JSON.stringify(row.user_id) +
          ': secret does not open under its previous key, left as is (' + (err as Error).message + ')');
        unreadable.push({ userId: row.user_id as string, id: row.id as string });
        return 0;
      }
      return await this._setSecret(row, this.tokenProtection.sealSecret(ctx, clear));
    });
    return Object.assign(res, { unreadable });
  }

  /** Whether a secret is sealed under another key than the configured one. */
  async hasForeignKeySecrets (): Promise<boolean> {
    const own = SEALED_PREFIX + this.tokenProtection.kid + '.';
    const res = await this.db.query('SELECT 1 FROM webhooks WHERE ' + SEALED_SECRET_WHERE + ' AND left(secret, $1) <> $2 LIMIT 1',
      [own.length, own]);
    return res.rows.length > 0;
  }

  async secretStatus (): Promise<SealStatus> {
    const res = await this.db.query(
      'SELECT CASE WHEN secret IS NULL THEN \'none\' WHEN secret NOT LIKE \'sealed:%\' THEN \'clear\' ' +
      `ELSE substr(secret, ${SEALED_PREFIX.length + 1}, 8) END AS k, COUNT(*)::int AS n FROM webhooks GROUP BY 1`);
    const status: SealStatus = { clear: 0, sealedCurrentKey: 0, sealedOtherKeys: {} };
    for (const r of res.rows) {
      if (r.k === 'none') continue;
      if (r.k === 'clear') status.clear = r.n as number;
      else if (r.k === this.tokenProtection.kid) status.sealedCurrentKey = r.n as number;
      else status.sealedOtherKeys[r.k as string] = r.n as number;
    }
    return status;
  }
}

export { WebhooksPG };
