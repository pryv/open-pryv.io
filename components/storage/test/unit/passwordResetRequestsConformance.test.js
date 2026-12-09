/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const storage = require('storage');
const conformanceTests = require('storages/interfaces/baseStorage/conformance/PasswordResetRequests.test.js').default;

// The PasswordResetRequests contract, against the engine the run selects (STORAGE_ENGINE).
describe('[PRCF] PasswordResetRequests conformance (selected engine)', () => {
  let store;
  before(async () => {
    store = (await storage.getStorageLayer()).passwordResetRequests;
  });
  conformanceTests(() => store, (done) => store.clearAll(done));
});
