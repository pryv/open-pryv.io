/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';

import type { SqliteDb } from './types.ts';
const require = createRequire(import.meta.url);

const concurrentSafeWrite = require('./concurrentSafeWrite.ts');

/**
 * Transaction wrapper over one SQLite connection: BEGIN, `fn`, then COMMIT,
 * or ROLLBACK when `fn` throws. BEGIN/COMMIT/ROLLBACK apply to the whole
 * connection, so nothing else may use it meanwhile.
 *
 * Not used by the engine (the data stores use a pass-through transaction, see
 * localDataStoreSQLite). As written it does not hold for an async `fn`:
 * `concurrentSafeWrite.execute` runs its statement synchronously and does not
 * await the promise it returns, so `run()` resolves before COMMIT, without
 * `fn`'s result, and a rejection of `fn` is not propagated.
 */
class LocalTransactionSQLite {
  db: SqliteDb;

  constructor (db: SqliteDb) {
    this.db = db;
  }

  async run<T> (fn: (db: SqliteDb) => Promise<T> | T): Promise<T> {
    return await concurrentSafeWrite.execute(async () => {
      this.db.prepare('BEGIN').run();
      try {
        const out = await fn(this.db);
        this.db.prepare('COMMIT').run();
        return out;
      } catch (err) {
        try { this.db.prepare('ROLLBACK').run(); } catch (_) { /* swallow */ }
        throw err;
      }
    });
  }
}

export { LocalTransactionSQLite };
