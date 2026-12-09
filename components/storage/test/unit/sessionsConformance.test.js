/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const storage = require('storage');
const conformanceTests = require('storages/interfaces/baseStorage/conformance/Sessions.test.js').default;

// The Sessions contract, against the engine the run selects (STORAGE_ENGINE).
describe('[SECF] Sessions conformance (selected engine)', () => {
  let sessions;
  before(async () => {
    sessions = (await storage.getStorageLayer()).sessions;
  });
  conformanceTests(() => sessions, (done) => sessions.clearAll(done));
});
