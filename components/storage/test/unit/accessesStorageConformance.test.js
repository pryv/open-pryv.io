/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const storage = require('storage');
const conformanceTests = require('storages/interfaces/baseStorage/conformance/AccessesStorage.test.js').default;
const { indexedUserId, unindexUserIds } = require('test-helpers/src/indexedUserIds.ts');

// The AccessesStorage contract, against the engine the run selects (STORAGE_ENGINE).
describe('[ASCF] AccessesStorage conformance', () => {
  let accesses;
  before(async () => {
    await storage.userLocalDirectory.init();
    accesses = (await storage.getStorageLayer()).accesses;
  });
  after(() => unindexUserIds());
  conformanceTests(
    () => accesses,
    indexedUserId,
    (userId, done) => accesses.removeAll(userId, done)
  );
});
