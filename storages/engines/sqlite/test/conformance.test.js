/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const cuid = require('cuid');
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const userLocalDirectory = require('../../../test/helpers').userLocalDirectory;
const { SqliteStorage: Storage } = require('storages/engines/sqlite/src/userSQLite/Storage.ts');
const conformanceTests = require('storages/interfaces/auditStorage/conformance/AuditStorage.test.js').default;
const auditChainConformance = require('storages/interfaces/auditStorage/conformance/AuditChain.test.js').default;
const auditChainVerifyConformance = require('storages/interfaces/auditStorage/conformance/AuditChainVerify.test.js').default;
const { _setSummaryChunkRows } = require('storages/engines/sqlite/src/userSQLite/UserDatabase.ts');

describe('[SQCF] UserSQLite conformance', () => {
  conformanceTests(
    async () => {
      await userLocalDirectory.init();
      const storage = new Storage(uniqueName('audit-test-', 19));
      await storage.init();
      return storage;
    },
    () => cuid(),
    async (userId) => {
      await userLocalDirectory.deleteUserDirectory(userId);
    },
    {
      setSummaryChunkRows: _setSummaryChunkRows,
      // This test storage has a name of its own: its file in the trail's
      // directory holds only the rows the tests wrote.
      removePlatformTrailRows: async (storage) => {
        const fs = require('node:fs');
        const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
        storage.closeUser(PLATFORM_TRAIL_USER_ID);
        const dbPath = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
        for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) fs.rmSync(file, { force: true });
      }
    }
  );
});

describe('[SQCH] UserSQLite audit chain conformance', () => {
  const name = uniqueName('audit-test-', 19);
  const handle = async (storage, userId) => (await storage.forUser(userId)).db;
  auditChainConformance(
    async () => {
      await userLocalDirectory.init();
      const storage = new Storage(name);
      await storage.init();
      return storage;
    },
    () => cuid(),
    async (userId) => {
      await userLocalDirectory.deleteUserDirectory(userId);
    },
    {
      // Another storage on the same files: another handle on each database.
      otherStorage: async () => {
        const other = new Storage(name);
        await other.init();
        other.useAuditChain(true);
        return other;
      },
      closeOtherStorage: async (other) => other.close(),
      // Another process writing the same file at the same time.
      writeElsewhere: async (storage, userId, n, idPrefix) => {
        const { spawn } = require('node:child_process');
        const path = require('node:path');
        const script = path.join(path.dirname(require.resolve('storages/engines/sqlite/src/userSQLite/UserDatabase.ts')), '..', '..', 'test', 'support', 'auditChainWriter.js');
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [script, storage.existingPathForUser(userId), userId, String(n), idPrefix], { stdio: ['ignore', 'inherit', 'pipe'] });
          let stderr = '';
          child.stderr.on('data', (d) => { stderr += d; });
          child.on('error', reject);
          child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('writer process exited with ' + code + ': ' + stderr)));
        });
      },
      dropHead: async (storage, userId) => { (await handle(storage, userId)).prepare('DELETE FROM audit_chain_head').run(); },
      takeSeq: async (storage, userId, seq) => {
        (await handle(storage, userId)).prepare('INSERT INTO audit_chain (seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES (?, ?, ?, ?, ?, 1)')
          .run(seq, 'taken-' + seq, 'live', '0'.repeat(64), '0'.repeat(64));
      },
      breakChain: async (storage, userId) => {
        const db = await handle(storage, userId);
        db.prepare('ALTER TABLE audit_chain RENAME TO audit_chain_broken').run();
        return async () => { db.prepare('ALTER TABLE audit_chain_broken RENAME TO audit_chain').run(); };
      },
      deleteRecordOnly: async (storage, userId, eventId) => { (await handle(storage, userId)).prepare('DELETE FROM events WHERE eventid = ?').run(eventId); },
      // A column missing from the row: its insert fails (a named parameter is missing).
      badImportRow: (row) => { const { type: _type, ...rest } = row; return rest; },
      scrub: async (storage, userId) => {
        const { scrubAuditFile } = require('storages/engines/sqlite/src/auditAccessIntegrityScrub.ts');
        return await scrubAuditFile(storage.existingPathForUser(userId));
      },
      // `toDB` refuses an empty stream id, alone or among others.
      refusedVectors: ['R09-streamIds-empty-pg', 'R19-streamIds-a-empty']
    }
  );
});

describe('[SQCV] UserSQLite audit chain verifier conformance', () => {
  const name = uniqueName('audit-test-', 19);
  const fs = require('node:fs');
  const handle = async (storage, userId) => (await storage.forUser(userId)).db;
  auditChainVerifyConformance(
    async () => {
      await userLocalDirectory.init();
      const storage = new Storage(name);
      await storage.init();
      return storage;
    },
    () => cuid(),
    async (userId) => {
      await userLocalDirectory.deleteUserDirectory(userId);
    },
    {
      openReadOnly: async () => require('storages/engines/sqlite/src/auditChainReadOnly.ts')
        .openAuditReadOnly({ path: userLocalDirectory.getBasePath(), storageId: name }),
      tamper: async (storage, userId) => {
        const db = await handle(storage, userId);
        return {
          deleteRecord: async (eventId) => { db.prepare('DELETE FROM events WHERE eventid = ?').run(eventId); },
          renameRecord: async (eventId, newId) => { db.prepare('UPDATE events SET eventid = ? WHERE eventid = ?').run(newId, eventId); },
          deleteChainRow: async (seq) => { db.prepare('DELETE FROM audit_chain WHERE seq = ?').run(seq); },
          swapChainRecords: async (a, b) => {
            const idOf = (seq) => db.prepare('SELECT eventid FROM audit_chain WHERE seq = ?').get(seq).eventid;
            const [ia, ib] = [idOf(a), idOf(b)];
            db.transaction(() => {
              db.prepare('UPDATE audit_chain SET eventid = ? WHERE seq = ?').run('swap-' + ia, a);
              db.prepare('UPDATE audit_chain SET eventid = ? WHERE seq = ?').run(ia, b);
              db.prepare('UPDATE audit_chain SET eventid = ? WHERE seq = ?').run(ib, a);
            })();
          },
          dropHead: async () => { db.prepare('DELETE FROM audit_chain_head').run(); },
          rewindHead: async (seq, rowHash) => { db.prepare('UPDATE audit_chain_head SET seq = ?, row_hash = ?').run(seq, rowHash); },
          graftFrom: async (donor) => {
            storage.closeUser(userId);
            storage.closeUser(donor);
            const to = storage.existingPathForUser(userId);
            for (const f of [to + '-wal', to + '-shm']) fs.rmSync(f, { force: true });
            fs.copyFileSync(storage.existingPathForUser(donor), to);
          },
          insertChainRow: async (seq, eventId) => {
            db.prepare('INSERT INTO audit_chain (seq, eventid, origin, prev_hash, row_hash, chain_version) VALUES (?, ?, \'live\', ?, ?, 1)')
              .run(seq, eventId, '0'.repeat(64), '0'.repeat(64));
          },
          setChainRow: async (seq, prevHash, rowHash) => { db.prepare('UPDATE audit_chain SET prev_hash = ?, row_hash = ? WHERE seq = ?').run(prevHash, rowHash, seq); },
          deleteCheckpoints: async () => { db.prepare('DELETE FROM audit_checkpoints').run(); },
          dropChainTable: async () => {
            db.prepare('DROP TABLE audit_chain').run();
            storage.closeUser(userId);
          },
          dropChainTables: async () => {
            for (const table of ['audit_chain', 'audit_chain_head', 'audit_checkpoints']) db.prepare(`DROP TABLE ${table}`).run();
            storage.closeUser(userId);
          }
        };
      }
    }
  );
});
