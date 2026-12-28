/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const timestamp = require('unix-timestamp');
const { _internals } = require('./_internals.ts');
const encryption = require('utils').encryption;
const { STORE_KEY_VALUES_FORMAT } = require('../../../interfaces/baseStorage/UserAccountStorage.ts');

/** Same-instant writes of one account field placed after each other, at most. */
const MAX_SAME_TIME_RETRIES = 10;

interface PgQueryResult {
  rows: Array<Record<string, unknown>>;
}

interface PgDb {
  ensureConnect: () => Promise<void>;
  query: (sql: string, params?: unknown[]) => Promise<PgQueryResult>;
  withTransaction: <T>(fn: (client: { query: (sql: string, params?: unknown[]) => Promise<PgQueryResult> }) => Promise<T>) => Promise<T>;
}

interface PasswordExport { time: number; hash: string; createdBy: string }
interface StoreKVExport { storeId: string; key: string; value: unknown }
interface AccountFieldExport { field: string; value: unknown; time: number; createdBy: string }
interface ImportData {
  passwords?: Array<{ time: number; hash: string; createdBy?: string; created_by?: string }>;
  storeKeyValues?: Array<{ storeId?: string; store_id?: string; key: string; value: unknown }>;
  accountFields?: Array<{ field: string; value: unknown; time: number; createdBy?: string; created_by?: string }>;
}
interface UserExport {
  storeKeyValuesFormat: number;
  passwords: PasswordExport[];
  storeKeyValues: StoreKVExport[];
  accountFields: AccountFieldExport[];
}

let db: PgDb;

/** Ids per statement of the reads over many accounts (`getAccountFieldForUsers`, `getAllForUsers`). */
const IDS_PER_STATEMENT = 1000;

function chunksOf (ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_STATEMENT) out.push(ids.slice(i, i + IDS_PER_STATEMENT));
  return out;
}

const userAccountStorage = (_internals.createUserAccountStorage as (impl: unknown) => unknown)({
  async init (): Promise<void> {
    db = _internals.databasePG as PgDb;
    await db.ensureConnect();
  },

  async getPasswordHash (userId: string): Promise<string | undefined> {
    const res = await db.query(
      'SELECT hash FROM passwords WHERE user_id = $1 ORDER BY time DESC LIMIT 1',
      [userId]
    );
    return res.rows.length > 0 ? (res.rows[0].hash as string) : undefined;
  },

  async addPasswordHash (userId: string, passwordHash: string, createdBy: string, time?: number): Promise<{ time: number, hash: string, createdBy: string }> {
    const t = time || timestamp.now();
    await db.query(
      'INSERT INTO passwords (user_id, time, hash, created_by) VALUES ($1, $2, $3, $4)',
      [userId, t, passwordHash, createdBy]
    );
    return { time: t, hash: passwordHash, createdBy };
  },

  async getCurrentPasswordTime (userId: string): Promise<number> {
    const res = await db.query(
      'SELECT time FROM passwords WHERE user_id = $1 ORDER BY time DESC LIMIT 1',
      [userId]
    );
    if (res.rows.length === 0) {
      throw new Error(`No password found in database for user id "${userId}"`);
    }
    return res.rows[0].time as number;
  },

  async passwordExistsInHistory (userId: string, password: string, historyLength: number): Promise<boolean> {
    const res = await db.query(
      'SELECT hash FROM passwords WHERE user_id = $1 ORDER BY time DESC LIMIT $2',
      [userId, historyLength]
    );
    for (const row of res.rows) {
      if (await encryption.compare(password, row.hash)) {
        return true;
      }
    }
    return false;
  },

  async clearHistory (userId: string): Promise<void> {
    await db.query('DELETE FROM passwords WHERE user_id = $1', [userId]);
  },

  getKeyValueDataForStore (storeId: string): StoreKeyValueData {
    return new StoreKeyValueData(storeId);
  },

  // -- Account fields --

  async getAccountFields (userId: string): Promise<Record<string, unknown>> {
    const res = await db.query(
      'SELECT DISTINCT ON (field) field, value FROM account_fields WHERE user_id = $1 ORDER BY field, time DESC',
      [userId]
    );
    const fields: Record<string, unknown> = {};
    for (const row of res.rows) {
      fields[row.field as string] = row.value;
    }
    return fields;
  },

  async getAccountFieldsWithMeta (userId: string): Promise<Record<string, { value: unknown; time: number; createdBy: string; firstTime: number }>> {
    const res = await db.query(
      'SELECT DISTINCT ON (field) field, value, time, created_by, ' +
      'MIN(time) OVER (PARTITION BY field) AS first_time ' +
      'FROM account_fields WHERE user_id = $1 ORDER BY field, time DESC',
      [userId]
    );
    const fields: Record<string, { value: unknown; time: number; createdBy: string; firstTime: number }> = {};
    for (const row of res.rows) {
      fields[row.field as string] = {
        value: row.value,
        time: row.time as number,
        createdBy: row.created_by as string,
        firstTime: row.first_time as number
      };
    }
    return fields;
  },

  async getAccountField (userId: string, field: string): Promise<unknown | null> {
    const res = await db.query(
      'SELECT value FROM account_fields WHERE user_id = $1 AND field = $2 ORDER BY time DESC LIMIT 1',
      [userId, field]
    );
    return res.rows.length > 0 ? res.rows[0].value : null;
  },

  async getAccountFieldForUsers (userIds: string[], field: string): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    for (const ids of chunksOf(userIds)) {
      const res = await db.query(
        'SELECT DISTINCT ON (user_id) user_id, value FROM account_fields WHERE user_id = ANY($1::text[]) AND field = $2 ORDER BY user_id, time DESC',
        [ids, field]
      );
      for (const row of res.rows) {
        if (row.value != null) out.set(row.user_id as string, row.value);
      }
    }
    return out;
  },

  async setAccountField (userId: string, field: string, value: unknown, createdBy: string, time?: number): Promise<{ field: string; value: unknown; time: number; createdBy: string }> {
    let t = time || timestamp.now();
    // Versions are keyed by their time (seconds, to the millisecond): a write
    // landing on the same instant as another version of the field goes one
    // millisecond after it.
    for (let attempt = 0; ; attempt++) {
      try {
        await db.query(
          'INSERT INTO account_fields (user_id, field, value, time, created_by) VALUES ($1, $2, $3, $4, $5)',
          [userId, field, JSON.stringify(value), t, createdBy]
        );
        return { field, value, time: t, createdBy };
      } catch (err) {
        if ((err as { code?: string }).code !== '23505' || attempt >= MAX_SAME_TIME_RETRIES) throw err;
        t = Math.round((t + 0.001) * 1000) / 1000;
      }
    }
  },

  async getAccountFieldHistory (userId: string, field: string, limit?: number): Promise<Array<{ value: unknown; time: number; createdBy: string }>> {
    let sql = 'SELECT value, time, created_by FROM account_fields WHERE user_id = $1 AND field = $2 ORDER BY time DESC';
    const params: unknown[] = [userId, field];
    if (limit != null) {
      sql += ' LIMIT $3';
      params.push(limit);
    }
    const res = await db.query(sql, params);
    return res.rows.map((r: Record<string, unknown>) => ({
      value: r.value,
      time: r.time as number,
      createdBy: r.created_by as string
    }));
  },

  async deleteAccountField (userId: string, field: string): Promise<void> {
    await db.query(
      'DELETE FROM account_fields WHERE user_id = $1 AND field = $2',
      [userId, field]
    );
  },

  async rewriteAccountFieldValue (userId: string, field: string, expected: unknown, next: unknown): Promise<boolean> {
    // One statement: the latest version, only while it holds `expected`.
    const res = await db.query(
      'UPDATE account_fields SET value = $4::jsonb WHERE user_id = $1 AND field = $2 AND value = $3::jsonb AND time = ' +
      '(SELECT MAX(time) FROM account_fields WHERE user_id = $1 AND field = $2) RETURNING time',
      [userId, field, JSON.stringify(expected), JSON.stringify(next)]
    );
    return res.rows.length === 1;
  },

  // -- Migration methods --

  /**
   * One order on every engine, so bundles of an account made on different
   * engines are equal: passwords by time, store key-values by store then key,
   * field versions by field then time. Names sort byte-wise (`COLLATE "C"`),
   * as SQLite sorts them.
   */
  async _exportAll (userId: string): Promise<UserExport> {
    const passwords = await db.query(
      'SELECT time, hash, created_by FROM passwords WHERE user_id = $1 ORDER BY time',
      [userId]
    );
    const storeData = await db.query(
      'SELECT store_id, key, value FROM store_key_values WHERE user_id = $1 ORDER BY store_id COLLATE "C", key COLLATE "C"',
      [userId]
    );
    const accountFieldsData = await db.query(
      'SELECT field, value, time, created_by FROM account_fields WHERE user_id = $1 ORDER BY field COLLATE "C", time',
      [userId]
    );
    return {
      storeKeyValuesFormat: STORE_KEY_VALUES_FORMAT,
      passwords: passwords.rows.map((r: Record<string, unknown>) => ({
        time: r.time as number,
        hash: r.hash as string,
        createdBy: r.created_by as string
      })),
      storeKeyValues: storeData.rows.map((r: Record<string, unknown>) => ({
        storeId: r.store_id as string,
        key: r.key as string,
        value: r.value
      })),
      accountFields: accountFieldsData.rows.map((r: Record<string, unknown>) => ({
        field: r.field as string,
        value: r.value,
        time: r.time as number,
        createdBy: r.created_by as string
      }))
    };
  },

  /**
   * A restore, in one transaction. It targets an empty account: an entry
   * already stored (password or field version at the same time, a key of a
   * store) refuses the whole import, nothing written (as on SQLite).
   */
  async _importAll (userId: string, data: ImportData): Promise<void> {
    await db.withTransaction(async (client) => {
      for (const p of data.passwords ?? []) {
        await client.query(
          'INSERT INTO passwords (user_id, time, hash, created_by) VALUES ($1, $2, $3, $4)',
          [userId, p.time, p.hash, p.createdBy || p.created_by]
        );
      }
      // Store key-values: each value as itself (`storeKeyValuesAsValues` turns
      // an earlier SQLite export's JSON text into values first). A null value
      // is no entry, as with `set`.
      for (const kv of data.storeKeyValues ?? []) {
        if (kv.value == null) continue;
        await client.query(
          'INSERT INTO store_key_values (user_id, store_id, key, value) VALUES ($1, $2, $3, $4)',
          [userId, kv.storeId || kv.store_id, kv.key, JSON.stringify(kv.value)]
        );
      }
      for (const af of data.accountFields ?? []) {
        await client.query(
          'INSERT INTO account_fields (user_id, field, value, time, created_by) VALUES ($1, $2, $3, $4, $5)',
          [userId, af.field, JSON.stringify(af.value), af.time, af.createdBy || af.created_by]
        );
      }
    });
  },

  async _clearAll (userId: string): Promise<void> {
    await db.query('DELETE FROM passwords WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM store_key_values WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM account_fields WHERE user_id = $1', [userId]);
  }
});

/**
 * Key-value store scoped to a storeId.
 */
class StoreKeyValueData {
  storeId: string;

  constructor (storeId: string) {
    this.storeId = storeId;
  }

  async getAll (userId: string): Promise<Record<string, unknown>> {
    const res = await db.query(
      'SELECT key, value FROM store_key_values WHERE user_id = $1 AND store_id = $2',
      [userId, this.storeId]
    );
    const result: Record<string, unknown> = {};
    for (const row of res.rows) {
      result[row.key as string] = row.value;
    }
    return result;
  }

  async getAllForUsers (userIds: string[]): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    for (const ids of chunksOf(userIds)) {
      const res = await db.query(
        'SELECT user_id, key, value FROM store_key_values WHERE user_id = ANY($1::text[]) AND store_id = $2',
        [ids, this.storeId]
      );
      for (const row of res.rows) {
        const userId = row.user_id as string;
        let entry = out.get(userId);
        if (entry == null) {
          entry = {};
          out.set(userId, entry);
        }
        entry[row.key as string] = row.value;
      }
    }
    return out;
  }

  async get (userId: string, key: string): Promise<unknown | null> {
    const res = await db.query(
      'SELECT value FROM store_key_values WHERE user_id = $1 AND store_id = $2 AND key = $3',
      [userId, this.storeId, key]
    );
    return res.rows.length > 0 ? res.rows[0].value : null;
  }

  async set (userId: string, key: string, value: unknown): Promise<void> {
    if (value === null || value === undefined) {
      await db.query(
        'DELETE FROM store_key_values WHERE user_id = $1 AND store_id = $2 AND key = $3',
        [userId, this.storeId, key]
      );
    } else {
      await db.query(
        'INSERT INTO store_key_values (user_id, store_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, store_id, key) DO UPDATE SET value = $4',
        [userId, this.storeId, key, JSON.stringify(value)]
      );
    }
  }
}

export { userAccountStorage };
