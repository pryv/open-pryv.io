/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createId: cuid } = require('@paralleldrive/cuid2');
const helpers = require('../../../test/helpers');
const { DatabasePG } = require('../src/DatabasePG.ts');
const { AuditStoragePG } = require('../src/AuditStoragePG.ts');
const conformanceTests = require('storages/interfaces/auditStorage/conformance/AuditStorage.test.js').default;
const auditChainConformance = require('storages/interfaces/auditStorage/conformance/AuditChain.test.js').default;
const auditChainVerifyConformance = require('storages/interfaces/auditStorage/conformance/AuditChainVerify.test.js').default;

/** A storage on its own pool, the users index in the same database. */
async function newStorage () {
  await helpers.dependencies.init();
  const db = new DatabasePG(helpers.state.config);
  await db.waitForConnection();
  // Set up getLogger on _internals for AuditStoragePG
  const { _internals } = require('../src/_internals.ts');
  if (!_internals.getLogger) {
    _internals.set('getLogger', helpers.getLogger);
  }
  // The users index is in this database (base storage on PostgreSQL), so
  // the refusal of unindexed ids can be switched on (off until told).
  const storage = new AuditStoragePG(db, undefined, { seesUsersIndex: true });
  await storage.init();
  return { db, storage };
}

/** Every audit row of the trails whose id starts with `prefix`. */
async function removeTrails (db, prefix) {
  for (const table of ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints']) {
    await db.query(`DELETE FROM ${table} WHERE user_id LIKE $1`, [prefix + '%']);
  }
}

describe('[PGAC] PostgreSQL AuditStorage conformance', function () {
  before(function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
  });

  let db;

  conformanceTests(
    async () => {
      const made = await newStorage();
      db = made.db;
      return made.storage;
    },
    () => 'pg-audit-' + cuid(),
    async (userId) => {
      if (db) await removeTrails(db, userId);
    },
    {
      removePlatformTrailRows: async (_storage, eventIds) => {
        const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
        await db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = ANY($2::text[])', [PLATFORM_TRAIL_USER_ID, eventIds]);
      }
    }
  );
});

describe('[PGCH] PostgreSQL audit chain conformance', function () {
  before(function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
  });

  let db;

  auditChainConformance(
    async () => {
      const made = await newStorage();
      db = made.db;
      return made.storage;
    },
    () => 'pg-chain-' + cuid(),
    async (userId) => {
      if (db) {
        await removeTrails(db, userId);
        await db.query('DELETE FROM users_index WHERE user_id = $1', [userId]);
      }
    },
    {
      // A second pool: what another worker process does.
      otherStorage: async () => {
        const { storage } = await newStorage();
        storage.useAuditChain(true);
        return storage;
      },
      closeOtherStorage: async (other) => other.close(),
      writeElsewhere: async (_storage, userId, n, idPrefix) => {
        const { storage } = await newStorage();
        storage.useAuditChain(true);
        try {
          const trail = await storage.forUser(userId);
          const writes = [];
          for (let i = 0; i < n; i++) {
            const time = 1765000100 + i;
            writes.push(trail.createEvent({
              id: idPrefix + '-' + i,
              createdBy: 'system',
              modifiedBy: 'system',
              streamIds: ['access-chain-test', 'action-events.get'],
              time,
              endTime: time,
              created: time,
              modified: time,
              type: 'audit-log/pryv-api',
              content: { action: 'events.get', source: { name: 'other-pool' } }
            }));
          }
          await Promise.all(writes);
        } finally {
          storage.close();
        }
      },
      dropHead: async (_storage, userId) => { await db.query('DELETE FROM audit_chain_head WHERE user_id = $1', [userId]); },
      takeSeq: async (_storage, userId, seq) => {
        await db.query('INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES ($1, $2, $3, \'live\', $4, $4, 1)',
          [userId, seq, 'taken-' + seq, '0'.repeat(64)]);
      },
      breakChain: async () => {
        await db.query('ALTER TABLE audit_chain RENAME TO audit_chain_broken');
        return async () => { await db.query('ALTER TABLE audit_chain_broken RENAME TO audit_chain'); };
      },
      deleteRecordOnly: async (_storage, userId, eventId) => { await db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [userId, eventId]); },
      // JSONB refuses it: the row's own insert fails.
      badImportRow: (row) => ({ ...row, content: '{not json' }),
      scrub: async () => {
        const { scrubAuditEventsTable } = require('../src/auditAccessIntegrityScrub.ts');
        return await scrubAuditEventsTable(db);
      },
      indexUser: async (userId) => {
        await db.query('INSERT INTO users_index (username, user_id) VALUES ($1, $1) ON CONFLICT DO NOTHING', [userId]);
      },
      unindexUser: async (userId) => {
        await db.query('DELETE FROM users_index WHERE user_id = $1', [userId]);
      },
      UNINDEXED_USER_ERRCODE: require('../src/unindexedWritesGuard.ts').UNINDEXED_USER_ERRCODE,
      // PostgreSQL refuses U+0000 (JSONB and TEXT) and lone surrogates in JSONB:
      // the record's own insert fails, as without the chain.
      refusedVectors: ['R12-non-ascii-nfc', 'R12b-non-ascii-nfd', 'R18-lone-surrogates-content'],
      nulFreeVariants: true
    }
  );
});

describe('[PGCV] PostgreSQL audit chain verifier conformance', function () {
  before(function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
  });

  let db;
  const CHAIN_TABLES = ['audit_events', 'audit_chain', 'audit_chain_head', 'audit_checkpoints'];

  auditChainVerifyConformance(
    async () => {
      const made = await newStorage();
      db = made.db;
      return made.storage;
    },
    () => 'pg-verify-' + cuid(),
    async (userId) => {
      if (db) await removeTrails(db, userId);
    },
    {
      openReadOnly: async () => require('../src/auditChainReadOnly.ts').openAuditReadOnly(helpers.state.config),
      tamper: async (_storage, userId) => ({
        deleteRecord: async (eventId) => { await db.query('DELETE FROM audit_events WHERE user_id = $1 AND eventid = $2', [userId, eventId]); },
        renameRecord: async (eventId, newId) => { await db.query('UPDATE audit_events SET eventid = $3 WHERE user_id = $1 AND eventid = $2', [userId, eventId, newId]); },
        deleteChainRow: async (seq) => { await db.query('DELETE FROM audit_chain WHERE user_id = $1 AND seq = $2', [userId, seq]); },
        swapChainRecords: async (a, b) => {
          await db.withTransaction(async (client) => {
            const idOf = async (seq) => (await client.query('SELECT eventid FROM audit_chain WHERE user_id = $1 AND seq = $2', [userId, seq])).rows[0].eventid;
            const [ia, ib] = [await idOf(a), await idOf(b)];
            const set = (id, seq) => client.query('UPDATE audit_chain SET eventid = $3 WHERE user_id = $1 AND seq = $2', [userId, seq, id]);
            await set('swap-' + ia, a);
            await set(ia, b);
            await set(ib, a);
          });
        },
        dropHead: async () => { await db.query('DELETE FROM audit_chain_head WHERE user_id = $1', [userId]); },
        insertChainRow: async (seq, eventId) => {
          await db.query('INSERT INTO audit_chain (user_id, seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES ($1, $2, $3, \'live\', $4, $4, 1)',
            [userId, seq, eventId, '0'.repeat(64)]);
        },
        rewindHead: async (seq, rowHash) => { await db.query('UPDATE audit_chain_head SET seq = $2, row_hash = $3 WHERE user_id = $1', [userId, seq, rowHash]); },
        setChainRow: async (seq, prevHash, rowHash) => {
          await db.query('UPDATE audit_chain SET prev_hash = $3, row_hash = $4 WHERE user_id = $1 AND seq = $2', [userId, seq, prevHash, rowHash]);
        },
        deleteCheckpoints: async () => { await db.query('DELETE FROM audit_checkpoints WHERE user_id = $1', [userId]); },
        graftFrom: async (donor) => {
          await db.withTransaction(async (client) => {
            for (const table of CHAIN_TABLES) await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
            for (const table of CHAIN_TABLES) await client.query(`UPDATE ${table} SET user_id = $1 WHERE user_id = $2`, [userId, donor]);
          });
        }
      })
    }
  );
});
