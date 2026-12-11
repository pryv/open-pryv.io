/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { getUsersRepository } = require('business/src/users/index.ts');
const { getMall } = require('mall');

class Size {
  /**
   * Computes and updates storage size for the given user (`dbDocuments`,
   * `attachedFiles` account fields, each written only when it changed);
   * returns the per-store information it was computed from.
   */
  async computeForUser (user: { id: string; [k: string]: unknown }) {
    const mall = await getMall();
    const storageInfo = await mall.getUserStorageInfos(user.id);
    let dbDocuments = 0;
    let attachedFiles = 0;
    // files.sizeKb is in BYTES despite its name (pryv-datastore contract name, kept); attachedFiles is bytes.
    type StoreStorageInfo = { streams?: { count?: number }; events?: { count?: number }; files?: { sizeKb?: number } };
    for (const entry of Object.values(storageInfo) as Array<StoreStorageInfo>) {
      if (entry.streams?.count) dbDocuments += entry.streams?.count;
      if (entry.events?.count) dbDocuments += entry.events?.count;
      if (entry.files?.sizeKb) attachedFiles += entry.files?.sizeKb;
    }
    // Written, and told to the account's scoped listeners, only for a figure
    // that changed since the last pass: most accounts are left untouched.
    const usersRepository = await getUsersRepository();
    await usersRepository.setStorageUsed(user.id, { dbDocuments, attachedFiles });

    return storageInfo;
  }
}
export { Size };
