/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

export interface StoreKeyValueData {
  getAll (userId: string): Promise<Record<string, unknown>>;
  /**
   * Optional (feature-detected): `getAll` of each of `userIds` at once, an
   * account without any key of the store left out. An engine with one table
   * for every account answers in a few statements.
   */
  getAllForUsers? (userIds: string[]): Promise<Map<string, Record<string, unknown>>>;
  get (userId: string, key: string): Promise<unknown>;
  set (userId: string, key: string, value: unknown): Promise<void>;
}

export interface PasswordEntry {
  time: number;
  hash: string;
  createdBy: string;
}

export interface AccountFieldEntry {
  field: string;
  value: unknown;
  time: number;
  createdBy: string;
}

export interface AccountFieldHistoryEntry {
  value: unknown;
  time: number;
  createdBy: string;
}

/** Current value of an account field, with the times recorded in its history. */
export interface AccountFieldWithMeta {
  value: unknown;
  /** Time of the current value (latest entry). */
  time: number;
  /** Author of the current value. */
  createdBy: string;
  /** Time of the field's first entry. */
  firstTime: number;
}

/**
 * Format of `storeKeyValues` in an export, recorded as its
 * `storeKeyValuesFormat`. 2: each value as itself (what `get` answers), on
 * every engine; `_importAll` takes this form. An export without the marker
 * (earlier releases) holds, from PostgreSQL, each value as itself, and from
 * any other source (SQLite, v1), each value's JSON text: see
 * {@link storeKeyValuesAsValues}.
 */
const STORE_KEY_VALUES_FORMAT = 2;

export interface UserAccountStorageExport {
  passwords: PasswordEntry[];
  storeKeyValues: Array<{ storeId: string, key: string, value: unknown }>;
  accountFields?: AccountFieldEntry[];
  /** {@link STORE_KEY_VALUES_FORMAT} (absent: an export of an earlier release). */
  storeKeyValuesFormat?: number;
}

export interface UserAccountStorage {
  init (): Promise<void>;
  addPasswordHash (userId: string, hash: string, createdBy: string, time?: number): Promise<PasswordEntry>;
  /** Resolves to undefined when the user has no password (engine-aligned). */
  getPasswordHash (userId: string): Promise<string | undefined>;
  getCurrentPasswordTime (userId: string): Promise<number>;
  passwordExistsInHistory (userId: string, password: string, historyLength: number): Promise<boolean>;
  clearHistory (userId: string): Promise<void>;
  getKeyValueDataForStore (storeId: string): StoreKeyValueData;

  // Account fields
  getAccountFields (userId: string): Promise<Record<string, unknown>>;
  getAccountFieldsWithMeta (userId: string): Promise<Record<string, AccountFieldWithMeta>>;
  getAccountField (userId: string, field: string): Promise<unknown>;
  /**
   * Optional (feature-detected): the current value of `field` (its latest
   * version) of each of `userIds` at once; an account without the field, or
   * whose latest version is null (cleared), is left out.
   */
  getAccountFieldForUsers? (userIds: string[], field: string): Promise<Map<string, unknown>>;
  setAccountField (userId: string, field: string, value: unknown, createdBy: string, time?: number): Promise<AccountFieldEntry>;
  getAccountFieldHistory (userId: string, field: string, limit?: number): Promise<AccountFieldHistoryEntry[]>;
  deleteAccountField (userId: string, field: string): Promise<void>;
  /**
   * Replaces in place the current value of `field` (its latest version) with
   * `next`, only while it is `expected` (compared as stored, JSON); the
   * version keeps its time and author, no version is added. True when that
   * one version was written; false (nothing written) when the value changed
   * or the field is gone. For a value sealed again under another key, which
   * must not read as a change by the holder.
   */
  rewriteAccountFieldValue (userId: string, field: string, expected: unknown, next: unknown): Promise<boolean>;

  // Migration methods
  /** Store key-values as values, `storeKeyValuesFormat` set: the same form on every engine. */
  _exportAll (userId: string): Promise<UserAccountStorageExport>;
  /**
   * Store key-values as values (an earlier export first through
   * {@link storeKeyValuesAsValues}); a null value is no entry. A restore
   * targets an empty account: an entry already stored (password or field
   * version at the same time, a key of a store) refuses the whole import,
   * nothing written.
   */
  _importAll (userId: string, data: UserAccountStorageExport): Promise<void>;
  _clearAll (userId: string): Promise<void>;

  /**
   * Release whatever this process holds open for the user (the account
   * deletion calls it before wiping the user directory). Engines with no
   * per-user handle keep the default no-op.
   */
  closeUser (userId: string): void;
}

/**
 * UserAccountStorage prototype object.
 * All implementations inherit from this via {@link createUserAccountStorage}.
 */
const UserAccountStorage: UserAccountStorage = {
  async init () { throw new Error('Not implemented'); },

  async addPasswordHash (userId: string, hash: string, createdBy: string, time?: number): Promise<PasswordEntry> { throw new Error('Not implemented'); },

  async getPasswordHash (userId: string): Promise<string | undefined> { throw new Error('Not implemented'); },

  async getCurrentPasswordTime (userId: string): Promise<number> { throw new Error('Not implemented'); },

  async passwordExistsInHistory (userId: string, password: string, historyLength: number): Promise<boolean> { throw new Error('Not implemented'); },

  async clearHistory (userId: string): Promise<void> { throw new Error('Not implemented'); },

  getKeyValueDataForStore (storeId: string): StoreKeyValueData { throw new Error('Not implemented'); },

  // --- Account fields --- //

  async getAccountFields (userId: string): Promise<Record<string, unknown>> { throw new Error('Not implemented'); },

  async getAccountFieldsWithMeta (userId: string): Promise<Record<string, AccountFieldWithMeta>> { throw new Error('Not implemented'); },

  async getAccountField (userId: string, field: string): Promise<unknown> { throw new Error('Not implemented'); },

  async setAccountField (userId: string, field: string, value: unknown, createdBy: string, time?: number): Promise<AccountFieldEntry> { throw new Error('Not implemented'); },

  async getAccountFieldHistory (userId: string, field: string, limit?: number): Promise<AccountFieldHistoryEntry[]> { throw new Error('Not implemented'); },

  async deleteAccountField (userId: string, field: string): Promise<void> { throw new Error('Not implemented'); },

  async rewriteAccountFieldValue (userId: string, field: string, expected: unknown, next: unknown): Promise<boolean> { throw new Error('Not implemented'); },

  // --- Migration methods --- //

  async _exportAll (userId: string): Promise<UserAccountStorageExport> { throw new Error('Not implemented'); },

  async _importAll (userId: string, data: UserAccountStorageExport): Promise<void> { throw new Error('Not implemented'); },

  async _clearAll (userId: string): Promise<void> { throw new Error('Not implemented'); },

  closeUser (userId: string): void {}
};

// Limit tampering on existing properties
for (const propName of Object.getOwnPropertyNames(UserAccountStorage)) {
  Object.defineProperty(UserAccountStorage, propName, { configurable: false });
}

/**
 * Create a new UserAccountStorage object with the given implementation.
 */
function createUserAccountStorage (implementation: Partial<UserAccountStorage>): UserAccountStorage {
  return Object.assign(Object.create(UserAccountStorage), implementation);
}

/**
 * An export's store key-values in the form `_importAll` takes (format
 * {@link STORE_KEY_VALUES_FORMAT}), given the engine that wrote it
 * (`sourceEngine`, the backup manifest's `config.engine`). Only an export
 * without the marker whose source is not PostgreSQL changes: its string
 * values are JSON text, parsed (a text that does not parse, a row its own
 * engine could not read either, is kept as a string; a text such as `"42"`,
 * `"true"` or `"null"` becomes that number, boolean or no entry, which is
 * what `get` answered on the source engine). Returns a new object; `data` is
 * not modified. Throws on a marker this release does not know (an export of
 * a later release, or a damaged one): its values would be stored wrong.
 */
function storeKeyValuesAsValues<T extends { storeKeyValues?: Array<{ value: unknown }>, storeKeyValuesFormat?: number }> (data: T, sourceEngine: string | null | undefined): T {
  if (data == null) return data;
  const format = (data as { storeKeyValuesFormat?: unknown }).storeKeyValuesFormat;
  if (format !== undefined && format !== STORE_KEY_VALUES_FORMAT) {
    throw new Error(`Account data: store key-values in format ${JSON.stringify(format)}, which this release does not know ` +
      `(it reads format ${STORE_KEY_VALUES_FORMAT}, and exports without a format from earlier releases): written by a later release, or damaged`);
  }
  if (!Array.isArray(data.storeKeyValues)) return data;
  if (format != null || sourceEngine === 'postgresql') return data;
  const storeKeyValues = data.storeKeyValues.map((kv) => {
    if (typeof kv.value !== 'string') return kv;
    try {
      return { ...kv, value: JSON.parse(kv.value) };
    } catch {
      return kv;
    }
  });
  return { ...data, storeKeyValues, storeKeyValuesFormat: STORE_KEY_VALUES_FORMAT };
}

export { UserAccountStorage, createUserAccountStorage, storeKeyValuesAsValues, STORE_KEY_VALUES_FORMAT };
