/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Another process writing a trail, for the audit chain conformance: opens the
 * audit database file given, chain on, and writes `count` records at once.
 * Usage: node auditChainWriter.js <dbPath> <userId> <count> <idPrefix>
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const quiet = { debug () {}, info () {}, warn () {}, error (m) { process.stderr.write(String(m) + '\n'); } };
const { _internals } = require('storages/engines/sqlite/src/_internals.ts');
_internals.set('getLogger', () => quiet);
const { AuditUserDatabase } = require('storages/engines/sqlite/src/userSQLite/UserDatabase.ts');

const [dbPath, userId, countText, prefix] = process.argv.slice(2);
const count = Number(countText);
const db = new AuditUserDatabase({ getLogger: () => quiet }, { dbPath, userId, chain: { on: true } });
await db.init();
const writes = [];
for (let i = 0; i < count; i++) {
  const time = 1765000100 + i;
  writes.push(db.createEvent({
    id: prefix + '-' + i,
    createdBy: 'system',
    modifiedBy: 'system',
    streamIds: ['access-chain-test', 'action-events.get'],
    time,
    endTime: time,
    created: time,
    modified: time,
    trashed: false,
    type: 'audit-log/pryv-api',
    content: { action: 'events.get', source: { name: 'other-process' } }
  }));
}
const positions = await Promise.all(writes);
db.close();
if (positions.some((p) => p == null || typeof p.seq !== 'number')) {
  process.stderr.write('a record was not chained\n');
  process.exit(1);
}
