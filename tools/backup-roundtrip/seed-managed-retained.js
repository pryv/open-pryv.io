#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
// Round-trip fixture: writes, straight into the managed store of the
// configured core, the managed data of an erased account and its retention
// record, as the account erasure leaves them (no account, no users index
// entry). The backup's retained section then has something to carry.
//
// Usage: node tools/backup-roundtrip/seed-managed-retained.js <userId>
// Needs `managedStorage.active: true` in the configuration.

const path = require('path');
const root = path.resolve(__dirname, '../..');

require('@pryv/boiler').init({
  appName: 'backup-rt-seed',
  baseFilesDir: root,
  baseConfigDir: path.join(root, 'config'),
  extraConfigs: [{
    scope: 'default-paths',
    file: path.join(root, 'config/plugins/paths-config.js')
  }, {
    pluginAsync: require('../../config/plugins/systemStreams')
  }, {
    scope: 'default-audit-path',
    file: path.join(root, 'config/plugins/default-path.js')
  }, {
    plugin: require('../../config/plugins/core-identity')
  }]
});

(async () => {
  const userId = process.argv[2];
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(userId || '')) throw new Error('Usage: seed-managed-retained.js <userId>');
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  await require('storage').userLocalDirectory.init();
  const storages = require('storages');
  await storages.init(config);
  const store = storages.managedStore;
  if (store == null) throw new Error('managedStorage.active is not true: no managed store');
  const now = Math.floor(Date.now() / 1000);
  const stream = (id, parentId, name) => ({ id, name, parentId, created: now, createdBy: 'rt', modified: now, modifiedBy: 'rt' });
  const event = (id, streamId, content) => ({
    id,
    streamIds: [streamId],
    time: now,
    type: 'count/generic',
    content,
    created: now,
    createdBy: 'rt',
    modified: now,
    modifiedBy: 'rt'
  });
  await store.importUserStreams(userId, [stream('rt-billing', null, 'Billing'), stream('rt-billing-ai', 'rt-billing', 'AI')]);
  await store.importUserEvents(userId, [event('rtretainedevent000000001', 'rt-billing-ai', 1532), event('rtretainedevent000000002', 'rt-billing', 20)]);
  await store.retainUser(userId, { deletedAt: now, coreId: 'rt' });
  console.log(`retained managed data seeded for ${userId}`);
  process.exit(0);
})().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
