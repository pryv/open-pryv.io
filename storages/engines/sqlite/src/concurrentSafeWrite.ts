/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const WAIT_LIST_MS = [1, 2, 5, 10, 15, 20, 25, 25, 25, 50, 50, 100];
const { _internals } = require('./_internals.ts');
const logger = _internals.lazyLogger('sqliteConcurentWrites');
const { setTimeout } = require('timers/promises');

export { execute, initWALAndConcurrentSafeWriteCapabilities };

/**
 * Set the given DB to WAL journal mode, a zero busy timeout (`execute` retries
 * SQLITE_BUSY itself) and better-sqlite3's unsafe mode (writes allowed while a
 * statement iterator is open).
 */
async function initWALAndConcurrentSafeWriteCapabilities (db: { pragma: (s: string) => unknown; unsafeMode: (b: boolean) => unknown }): Promise<void> {
  await execute(() => {
    db.pragma('journal_mode = WAL');
  });
  await execute(() => {
    db.pragma('busy_timeout = 0'); // We take care of busy timeout ourselves as long as current driver does not go below the second
  });
  await execute(() => {
    db.unsafeMode(true);
  });
}

/**
 * Executes the given statement function, up to `retries` attempts while it
 * throws `SQLITE_BUSY` (or an extended busy code), waiting 1 ms to 100 ms
 * between attempts; throws once they are spent. `statement` must be
 * synchronous: a promise it returns is not awaited, so neither its result nor
 * its rejection reaches the caller.
 */
async function execute (statement: () => void, retries = 100): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      statement();
      return;
    } catch (err) {
      // Extended codes too (SQLITE_BUSY_SNAPSHOT, SQLITE_BUSY_RECOVERY, ...):
      // better-sqlite3 reports them by name, and they are just as retryable.
      const code = (err as { code?: string }).code;
      if (typeof code !== 'string' || !code.startsWith('SQLITE_BUSY')) {
        throw err;
      }
      const waitTime = i > (WAIT_LIST_MS.length - 1) ? 100 : WAIT_LIST_MS[i];
      await setTimeout(waitTime);
      logger.debug(`SQLITE_BUSY, retrying in ${waitTime} ms`);
    }
  }
  throw new Error(`Failed write action on SQLite after ${retries} retries`);
}
