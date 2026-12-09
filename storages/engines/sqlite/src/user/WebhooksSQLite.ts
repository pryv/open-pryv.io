/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Callback, UserOrId, Query } from '../../../../interfaces/_shared/types.ts';
import type { StoredWebhook } from '../../../../interfaces/_shared/domain.ts';
import type { DbRow } from './BaseStorageSQLite.ts';
import type { SqliteDb, SqlParam } from '../types.ts';
import type { TokenProtection } from '../../../../interfaces/_shared/tokenProtection.ts';
import {
  sealWebhookSecret, withOpenedWebhookSecret, refuseWebhookSecretCondition, webhookSecretContext, withoutReadMarker
} from '../../../../interfaces/_shared/webhookSecret.ts';
const require = createRequire(import.meta.url);

const { BaseStorageSQLite, decorateSQLiteDuplicateError } = require('./BaseStorageSQLite.ts') as typeof import('./BaseStorageSQLite.ts');
const { duplicateIndexError, tokensUnprotected } = require('./AccessesSQLite.ts') as typeof import('./AccessesSQLite.ts');
const { createId: generateId } = require('@paralleldrive/cuid2');
const timestamp = require('unix-timestamp');
const { _internals } = require('../_internals.ts');
const concurrentSafeWrite = require('../concurrentSafeWrite.ts');

const logger = _internals.lazyLogger('storage:webhooks-sqlite');

/** `data.secret` stored in clear (a row not converted yet). */
const CLEAR_SECRET_SQL = '(json_extract(data, \'$.secret\') IS NOT NULL AND substr(json_extract(data, \'$.secret\'), 1, 7) <> \'sealed:\')';
/** `data.secret` stored sealed (under any key). */
const SEALED_SECRET_SQL = '(substr(json_extract(data, \'$.secret\'), 1, 7) = \'sealed:\')';

type UserDbHandle = { db: SqliteDb, userId?: string | null, readyTables?: Set<string> };

/** On an item read with an unreadable secret: the stored secret and state (not serialized). */
const UNREADABLE_STORED = Symbol('webhook-secret-unreadable');
/** On an item to write: the stored secret to keep as is (not serialized). */
const KEEP_STORED_SECRET = Symbol('webhook-secret-keep-stored');
type PassResult = { rows: number; skipped: number };

function hasWebhooksTable (udb: UserDbHandle): boolean {
  return udb.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get('webhooks') != null;
}

/**
 * SQLite persistence for webhooks. The signing secret is stored sealed (see
 * `interfaces/_shared/webhookSecret.ts`); the item above carries it clear.
 */
class WebhooksSQLite extends BaseStorageSQLite<StoredWebhook> {
  tokenProtection: TokenProtection;

  constructor (tokenProtection: TokenProtection) {
    super();
    this.tableName = 'webhooks';
    this.hasDeletedCol = true;
    this.hasHeadIdCol = false;
    if (tokenProtection == null) {
      throw new Error('WebhooksSQLite requires a tokenProtection ref (signing secrets are never stored in clear)');
    }
    this.tokenProtection = tokenProtection;
  }

  applyDefaults (item: Partial<StoredWebhook>): StoredWebhook {
    const copy = Object.assign({}, item) as StoredWebhook;
    copy.id = copy.id || generateId();
    if (copy.deleted === undefined) copy.deleted = null;
    return copy;
  }

  protected itemToRow (item: Partial<StoredWebhook>, userId?: string | null): { id: string, head_id: SqlParam, deleted: SqlParam, data: string } {
    const keep = (item as Record<symbol, unknown>)[KEEP_STORED_SECRET];
    item = withoutReadMarker(item); // the read-time marker is never stored
    if (typeof keep === 'string') return super.itemToRow(Object.assign({}, item, { secret: keep }), userId);
    if (typeof item.secret !== 'string') return super.itemToRow(item, userId);
    if (typeof userId !== 'string' || userId.length === 0) throw new Error('WebhooksSQLite: the user id of the database is required to write a secret');
    return super.itemToRow(Object.assign({}, item, { secret: sealWebhookSecret(this.tokenProtection, userId, item.secret) }), userId);
  }

  rowToItem (row: DbRow | null | undefined, userId?: string | null): StoredWebhook | null {
    const item = super.rowToItem(row, userId);
    if (item == null) return item;
    const out = withOpenedWebhookSecret(this.tokenProtection, userId, item, logger);
    if (out.secret == null && typeof item.secret === 'string') {
      // Unreadable: what a read-modify-write must put back unless it writes them.
      (out as Record<symbol, unknown>)[UNREADABLE_STORED] = { secret: item.secret, state: item.state };
    }
    return out;
  }

  /**
   * An update of a webhook whose stored secret did not open keeps the stored
   * value and state (the item reads them as `null` / `inactive`) unless it
   * writes them: a damaged value stays for a `rekey`, the state is not
   * persisted as `inactive`.
   */
  protected applyUpdateToItem (item: Record<string, unknown> | null, updatedData: Record<string, unknown>): Record<string, unknown> {
    const merged = super.applyUpdateToItem(item, updatedData);
    const stored = (item as Record<symbol, { secret: string; state: unknown }> | null)?.[UNREADABLE_STORED];
    if (stored == null) return merged;
    const writes = (key: string): boolean => ['', '$set', '$unset'].some((op) => {
      const sub = op === '' ? updatedData : updatedData[op] as Record<string, unknown> | undefined;
      return sub != null && Object.prototype.hasOwnProperty.call(sub, key);
    });
    if (!writes('state')) {
      if (stored.state === undefined) delete merged.state; else merged.state = stored.state;
    }
    if (!writes('secret')) (merged as Record<symbol, unknown>)[KEEP_STORED_SECRET] = stored.secret;
    return merged;
  }

  buildWhere (query: Query, userId?: string | null): { sql: string, params: SqlParam[] } {
    refuseWebhookSecretCondition(query);
    return super.buildWhere(query, userId);
  }

  /** Before the first use of a user's database in this process: seal the secrets still in clear (not after `unprotect`). */
  protected async onUserDbReady (udb: UserDbHandle): Promise<void> {
    if (udb.readyTables?.has('webhooks')) return;
    if (tokensUnprotected()) return;
    await this.protectClearSecretsOfUser(udb);
    udb.readyTables?.add('webhooks');
  }

  /** Rewrite `data.secret` of the rows matching `where` with `next(stored)` (null: left), in one write transaction. */
  async _rewriteSecretsOfUser (udb: UserDbHandle, where: string, next: (stored: string, id: string) => string | null): Promise<PassResult> {
    const result: PassResult = { rows: 0, skipped: 0 };
    if (!hasWebhooksTable(udb)) return result;
    if (udb.db.prepare('SELECT 1 FROM webhooks WHERE ' + where + ' LIMIT 1').get() == null) return result;
    await concurrentSafeWrite.execute(() => udb.db.transaction(() => {
      const rows = udb.db.prepare<DbRow>('SELECT id, data FROM webhooks WHERE ' + where).all();
      const upd = udb.db.prepare('UPDATE webhooks SET data = ? WHERE id = ? AND data = ?');
      for (const row of rows) {
        const data = JSON.parse(row.data as string);
        const value = next(data.secret, row.id as string);
        if (value == null) { result.skipped++; continue; }
        data.secret = value;
        result.rows += upd.run(JSON.stringify(data), row.id, row.data).changes;
      }
    }).immediate());
    return result;
  }

  /** Seal the secrets of a user's database still stored in clear. Idempotent. */
  async protectClearSecretsOfUser (udb: UserDbHandle): Promise<number> {
    const userId = udb.userId as string;
    const res = await this._rewriteSecretsOfUser(udb, CLEAR_SECRET_SQL,
      (stored) => this.tokenProtection.sealSecret(webhookSecretContext(userId), stored));
    if (res.rows > 0) logger.info('webhook secrets at rest: ' + res.rows + ' secrets of user ' + userId + ' sealed');
    return res.rows;
  }

  /** Rollback aid: the clear secrets written back; one that does not open is left sealed (logged). */
  async unprotectSecretsOfUser (udb: UserDbHandle, unreadable?: Array<{ userId: string; id: string }>): Promise<PassResult> {
    const userId = udb.userId as string;
    return await this._rewriteSecretsOfUser(udb, SEALED_SECRET_SQL, (stored, id) => {
      try {
        return this.tokenProtection.openSecret(webhookSecretContext(userId), stored);
      } catch (err) {
        logger.error('webhook secrets at rest: webhook ' + JSON.stringify(id) + ' of user ' + JSON.stringify(userId) +
          ': secret unreadable, left sealed (' + (err as Error).message + ')');
        unreadable?.push({ userId, id });
        return null;
      }
    });
  }

  /** Re-seal under the configured key the secrets sealed under one of `previous` (one that does not open is left, counted and listed). */
  async rekeySecretsOfUser (udb: UserDbHandle, previous: TokenProtection[], unreadable?: Array<{ userId: string; id: string }>): Promise<PassResult> {
    const userId = udb.userId as string;
    const tp = this.tokenProtection;
    const ctx = webhookSecretContext(userId);
    const own = 'sealed:' + tp.kid + '.';
    return await this._rewriteSecretsOfUser(udb, SEALED_SECRET_SQL + ' AND substr(json_extract(data, \'$.secret\'), 1, ' + own.length + ') <> \'' + own + '\'',
      (stored, id) => {
        const from = previous.find((p) => p.ownsSealed(stored));
        if (from == null) return null;
        try {
          return tp.sealSecret(ctx, from.openSecret(ctx, stored));
        } catch (err) {
          logger.error('webhook secrets at rest: rekey: webhook ' + JSON.stringify(id) + ' of user ' + JSON.stringify(userId) +
            ': secret does not open under its previous key, left as is (' + (err as Error).message + ')');
          unreadable?.push({ userId, id });
          return null;
        }
      });
  }

  /** Counts per stored form of the secrets in a user's database (`k`: 'clear' or the key id). */
  secretStatusOfUser (udb: UserDbHandle): Array<{ k: string, n: number }> {
    if (!hasWebhooksTable(udb)) return [];
    return udb.db.prepare<{ k: string, n: number }>('SELECT CASE WHEN ' + CLEAR_SECRET_SQL + ' THEN \'clear\'' +
      ' ELSE substr(json_extract(data, \'$.secret\'), 8, 8) END AS k, COUNT(*) AS n FROM webhooks' +
      ' WHERE json_extract(data, \'$.secret\') IS NOT NULL GROUP BY 1').all();
  }

  /**
   * Enforce the uniqueness invariant the PG engine gets from UNIQUE INDEX
   * `idx_webhook_url` ON (user_id, access_id, url) WHERE deleted IS NULL.
   * SQLite stores webhook fields inside a JSON `data` TEXT column, so the
   * check happens at the JS layer before INSERT; the thrown error mimics
   * PG's shape so api-server's `err.isDuplicateIndex('url')` branch matches.
   * Check and insert run in one write transaction (BEGIN IMMEDIATE): as two
   * steps, two concurrent creates could both pass the check.
   */
  insertOne (userOrUserId: UserOrId, item: Partial<StoredWebhook>, callback: Callback<StoredWebhook | null>): void {
    const userId = this.getUserIdFromUserOrUserId(userOrUserId);
    const prepared = this.applyDefaults(item);
    const duplicateAwareCallback: Callback<StoredWebhook | null> = (err, result) => {
      if (err != null) decorateSQLiteDuplicateError(err);
      callback(err, result);
    };
    this._userDbAndWrite(userId, duplicateAwareCallback, (udb) => udb.db.transaction(() => {
      const { sql: where, params } = this.buildWhere({ deleted: null }, userId);
      const rows = udb.db.prepare<DbRow>(`SELECT id, data FROM ${this.tableName} ${where}`.trim()).all(...params);
      for (const row of rows) {
        // Compared on the stored JSON: url and accessId are stored clear, no secret opened.
        const ex = JSON.parse((row.data as string) || '{}') as Partial<StoredWebhook>;
        if (row.id === prepared.id) continue;
        if (ex.url != null && ex.url === prepared.url &&
            (ex.accessId ?? null) === (prepared.accessId ?? null)) {
          throw duplicateIndexError(['url'], { url: prepared.url });
        }
      }
      return this._insertOneSync(udb, prepared);
    }).immediate());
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
}

export { WebhooksSQLite };
