/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { startPrivateRqlite } from '../../../test/helpers/privateRqlite.js';
const require = createRequire(import.meta.url);
require('test-helpers/src/api-server-tests-config.ts');
const { DBrqlite } = require('../src/DBrqlite.ts');
const conformanceTests = require('platform/test/conformance/PlatformDB.test').default;
const adminStoreConformance = require('business/test/conformance/adminStore.js').default;
const platformConfigConformance = require('business/test/conformance/platformConfig.js').default;

// These suites wipe their store between tests: they run on a private rqlited
// of their own, never on the rqlite the other suites use (a wipe there would
// leave their accounts without platform rows).
describe('[RQPF] rqlite PlatformDB conformance', function () {
  this.timeout(60000);
  let rqlite;

  before(async function () {
    rqlite = await startPrivateRqlite(this, '[RQPF] rqlite PlatformDB conformance');
  });

  after(async function () {
    if (rqlite != null) await rqlite.stop();
  });

  async function newDB () {
    const db = new DBrqlite(rqlite.url);
    await db.init();
    return db;
  }

  conformanceTests(newDB);
  adminStoreConformance(newDB);
  platformConfigConformance(newDB);
});

// The same suites against a private rqlited that requires HTTP API
// credentials, through a client that sends them.
describe('[RQAU8] rqlite PlatformDB conformance with HTTP API credentials', function () {
  this.timeout(60000);
  const auth = { username: 'pryv', password: 'conformance-password-0123456789abcdef', enforce: true };
  let rqlite;

  before(async function () {
    rqlite = await startPrivateRqlite(this, '[RQAU8] rqlite PlatformDB conformance with credentials', { auth });
  });

  after(async function () {
    if (rqlite != null) await rqlite.stop();
  });

  async function newDB () {
    const db = new DBrqlite(rqlite.url, { auth });
    await db.init();
    return db;
  }

  it('[RQAU8A] the private rqlited refuses a client without the credentials', async function () {
    const res = await fetch(rqlite.url + '/db/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([['SELECT 1']])
    });
    if (res.status !== 401) throw new Error(`expected 401, got ${res.status}`);
  });

  conformanceTests(newDB);
  adminStoreConformance(newDB);
  platformConfigConformance(newDB);
});
