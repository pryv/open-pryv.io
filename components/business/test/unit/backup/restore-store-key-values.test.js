/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { RestoreOrchestrator } = require('business/src/backup/RestoreOrchestrator.ts');

// Store key-values of an account in a backup: written by this release as
// values (with the format marker) on both engines; by earlier releases as
// JSON text from SQLite, as values from PostgreSQL. The restore hands the
// account storage values in every case, telling the earlier forms apart by
// the engine the manifest names.

const USER = { userId: 'cjld2cjxh0000qzrmn831i7rn', username: 'kvuser' };
const VALUES = { obj: { a: 1 }, str: 'plain text', num: 42 };

async function * noItems () { /* nothing */ }

function makeReader (accountData, config) {
  const userReader = {
    readStreams: noItems,
    readAccesses: noItems,
    readProfile: noItems,
    readWebhooks: noItems,
    readEvents: noItems,
    readAudit: noItems,
    readSeries: noItems,
    readAttachments: noItems,
    async readAccountData () { return { accountFields: [{ field: 'language', value: 'en', time: 1, createdBy: 'test' }], ...accountData }; }
  };
  return {
    async readManifest () { return { formatVersion: 1, backupType: 'full', users: [USER], ...(config != null ? { config } : {}) }; },
    async openUser () { return userReader; },
    readPlatformData: noItems,
    readServerMappings: noItems
  };
}

// An orchestrator over stubs, recording what the account storage is given.
function makeOrchestrator () {
  const imported = [];
  const done = (...args) => { const cb = args[args.length - 1]; if (typeof cb === 'function') cb(null); };
  const collection = () => ({ importAll: done, clearAll: done });
  const o = Object.create(RestoreOrchestrator.prototype);
  o.logger = { info () {}, warn () {}, error () {} };
  o.storageLayer = { streams: collection(), accesses: collection(), profile: collection(), webhooks: collection(), events: collection() };
  o.usersLocalIndex = { async addUser () {}, async getUserId () { return null; }, async getUsername () { return null; } };
  o.userAccountStorage = {
    async _importAll (userId, data) { imported.push(data); },
    async setAccountField () {},
    async _clearAll () {},
    async getAccountFields () { return { language: 'en' }; },
    async getAccountField () { return null; }
  };
  o.eventFiles = { async saveAttachmentFromStream () {}, async removeAllForUser () {} };
  o.auditStorage = null;
  o.seriesConnection = null;
  o.platformDB = null;
  o.isReservedUsername = () => false;
  o.isListedUsername = () => false;
  return { o, imported };
}

const rows = (values, asText) => Object.entries(values).map(([key, value]) => ({ storeId: 's', key, value: asText ? JSON.stringify(value) : value }));
const valuesOf = (data) => Object.fromEntries(data.storeKeyValues.map((r) => [r.key, r.value]));

describe('[BKKV] restore: store key-values of an account', function () {
  const cases = [
    ['an earlier SQLite backup (JSON text)', { storeKeyValues: rows(VALUES, true) }, { engine: 'sqlite' }],
    ['an earlier PostgreSQL backup (values)', { storeKeyValues: rows(VALUES, false) }, { engine: 'postgresql' }],
    ['a backup of this release from SQLite', { storeKeyValuesFormat: 2, storeKeyValues: rows(VALUES, false) }, { engine: 'sqlite' }],
    ['a backup of this release from PostgreSQL', { storeKeyValuesFormat: 2, storeKeyValues: rows(VALUES, false) }, { engine: 'postgresql' }],
    ['an earlier backup naming no engine (SQLite account storage)', { storeKeyValues: rows(VALUES, true) }, null]
  ];

  for (const [what, accountData, config] of cases) {
    it(`[BKKV1] a full restore of ${what} gives the account storage each value as itself`, async function () {
      const { o, imported } = makeOrchestrator();
      await o.restoreAllUsers(makeReader(accountData, config), { skipPlatform: true });
      assert.strictEqual(imported.length, 1);
      assert.deepStrictEqual(valuesOf(imported[0]), VALUES);
    });
  }

  it('[BKKV2] a single-account restore of an earlier SQLite backup gives the account storage each value as itself', async function () {
    const { o, imported } = makeOrchestrator();
    await o.restoreUser(USER.userId, makeReader({ storeKeyValues: rows(VALUES, true) }, { engine: 'sqlite' }), { overwrite: true });
    assert.strictEqual(imported.length, 1);
    assert.deepStrictEqual(valuesOf(imported[0]), VALUES);
  });

  it('[BKKV3] a string value of an earlier PostgreSQL backup that reads as JSON stays a string', async function () {
    const { o, imported } = makeOrchestrator();
    await o.restoreAllUsers(makeReader({ storeKeyValues: [{ storeId: 's', key: 'k', value: '{"a":1}' }] }, { engine: 'postgresql' }), { skipPlatform: true });
    assert.deepStrictEqual(valuesOf(imported[0]), { k: '{"a":1}' });
  });

  it('[BKKV4] a backup whose store key-values carry a format this release does not know is refused, nothing imported', async function () {
    for (const format of [3, 1, 'x', null]) {
      const { o, imported } = makeOrchestrator();
      await assert.rejects(o.restoreAllUsers(makeReader({ storeKeyValuesFormat: format, storeKeyValues: rows(VALUES, false) }, { engine: 'sqlite' }), { skipPlatform: true }),
        /store key-values in format .* which this release does not know/, JSON.stringify(format));
      assert.strictEqual(imported.length, 0, JSON.stringify(format));
    }
  });
});
