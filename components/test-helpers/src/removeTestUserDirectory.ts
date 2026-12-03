/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Removes the user directory of a deleted test account, on the SQLite engine
 * (per-user files). `usersRepository.deleteOne` leaves it: the account
 * deletion flow wipes the directory as a step of its own. Left behind, these
 * directories pile up over a run, and the integrity check opens the files of
 * every directory the users index does not list.
 *
 * Fixture ids are reused (id === username): this process's handles on the
 * account and audit files are released first, as the account deletion and
 * the creation rollback do. The other per-user handles are reopened by their
 * next use, which checks the file is still the one they hold.
 *
 * PostgreSQL runs are left as they are.
 */
export async function removeTestUserDirectory (userId: string): Promise<void> {
  if (process.env.STORAGE_ENGINE !== 'sqlite') return;
  const storages = require('storages');
  storages.userAccountStorage?.closeUser?.(userId);
  storages.auditStorage?.closeUser?.(userId);
  await require('storage').userLocalDirectory.deleteUserDirectory(userId);
}
