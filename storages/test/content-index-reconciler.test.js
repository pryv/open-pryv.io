/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { getConfig } = require('@pryv/boiler');

const { reconcileContentIndexes, buildIndexStatements } = require('../engines/postgresql/src/contentIndexReconciler.ts');

const noopLogger = { debug () {}, info () {}, warn () {}, error () {} };

describe('[CQIX] Content-query index reconciler (PostgreSQL)', function () {
  describe('[IXSL] statement builder', () => {
    it('[IX01] builds the value index, the prefix index and the statistics object of a nested path', () => {
      const statements = buildIndexStatements({ field: 'content', path: 'drug.codes.atc', types: ['medication/exposure-assertion-v1'] });
      assert.deepStrictEqual(statements.map((s) => s.kind), ['index', 'index', 'statistics']);
      const [ju, tp, st] = statements;
      assert.match(ju.name, /^pryv_cq_[0-9a-f]{12}_ju$/);
      const base = ju.name.slice(0, -3);
      assert.strictEqual(tp.name, base + '_tp');
      assert.strictEqual(st.name, base + '_st');
      const value = '(content #> \'{"drug","codes","atc"}\')';
      const text = '(content #>> \'{"drug","codes","atc"}\')';
      const types = " AND type IN ('medication/exposure-assertion-v1')";
      assert.strictEqual(ju.sql, `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${base}_ju ON events (user_id, (${value})) ` +
        `WHERE (jsonb_typeof(${value}) IN ('number', 'boolean') OR (jsonb_typeof(${value}) = 'string' AND length(${text}) <= 512))${types}`);
      assert.strictEqual(tp.sql, `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${base}_tp ON events (user_id, (left(${text}, 256)) text_pattern_ops) ` +
        `WHERE jsonb_typeof(${value}) = 'string'${types}`);
      assert.strictEqual(st.sql, `CREATE STATISTICS IF NOT EXISTS ${base}_st ON (${value}) FROM events`);
    });

    it('[IX02] supports root $ (no statistics object) and clientData column', () => {
      const root = buildIndexStatements({ path: '$' });
      assert.deepStrictEqual(root.map((s) => s.name.slice(-3)), ['_ju', '_tp']);
      assert.match(root[0].sql, /ON events \(user_id, \(content\)\) WHERE \(jsonb_typeof\(content\) IN \('number', 'boolean'\) OR \(jsonb_typeof\(content\) = 'string' AND length\(\(content #>> '\{\}'\)\) <= 512\)\)$/);
      assert.match(root[1].sql, /ON events \(user_id, \(left\(\(content #>> '\{\}'\), 256\)\) text_pattern_ops\) WHERE jsonb_typeof\(content\) = 'string'$/);
      const [juCd] = buildIndexStatements({ field: 'clientData', path: 'ehr-sync:v2.externalId' });
      assert.match(juCd.sql, /ON events \(user_id, \(\(client_data #> '\{"ehr-sync:v2","externalId"\}'\)\)\)/);
    });

    it('[IX03] rejects invalid declarations loudly', () => {
      assert.throws(() => buildIndexStatements({ path: 'a..b' }), /Invalid path/);
      assert.throws(() => buildIndexStatements({ path: 'a', field: 'integrity' }), /field must be/);
      assert.throws(() => buildIndexStatements({ path: 'a', types: ["x'); DROP TABLE events; --"] }), /types/);
      assert.throws(() => buildIndexStatements({}), /missing "path"/);
    });

    it('[IX04] names are deterministic and types-order-insensitive', () => {
      const a = buildIndexStatements({ path: 'a.b', types: ['t/1', 't/2'] })[0].name;
      const b = buildIndexStatements({ path: 'a.b', types: ['t/2', 't/1'] })[0].name;
      assert.strictEqual(a, b);
    });

    it('[IX19] the compile counts the index bounds as the server does: characters, or UTF-8 bytes in a SQL_ASCII database', () => {
      const shape = require('../engines/postgresql/src/contentIndexShape.ts');
      const on = (op, value) => shape.indexClauseOf({ field: 'clientData', path: ['k'], op, value });
      const e = (n) => 'é'.repeat(n); // 2 bytes in UTF-8
      try {
        shape.setDeclaredPaths([{ field: 'clientData', segments: ['k'] }], 'UTF8');
        assert.strictEqual(shape.serverLength(e(300)), 300);
        assert.strictEqual(on('eq', e(512)), 'value');
        assert.strictEqual(on('eq', e(513)), null);
        assert.strictEqual(on('in', ['a', e(300)]), 'value');
        assert.strictEqual(on('prefix', e(256)), 'prefix');
        assert.strictEqual(on('prefix', e(257)), 'prefixStart');
        assert.strictEqual(shape.prefixKeyStart(e(300)), e(256));

        shape.setDeclaredPaths([{ field: 'clientData', segments: ['k'] }], 'SQL_ASCII');
        assert.strictEqual(shape.serverLength(e(300)), 600);
        assert.strictEqual(on('eq', e(256)), 'value'); // 512 bytes
        assert.strictEqual(on('eq', e(257)), null);
        assert.strictEqual(on('in', ['a', e(300)]), null);
        assert.strictEqual(on('prefix', e(128)), 'prefix'); // 256 bytes
        assert.strictEqual(on('prefix', e(129)), 'prefixStart');
        // Cut between characters, never inside one.
        assert.strictEqual(shape.prefixKeyStart('a' + e(128)), 'a' + e(127));
        assert.strictEqual(shape.prefixKeyStart('a'.repeat(254) + '\u{20000}'), 'a'.repeat(254));
        assert.strictEqual(on('eq', 'x'), 'value');
        assert.strictEqual(on('eq', 'x'.repeat(513)), null);
      } finally {
        shape.setDeclaredPaths([]);
      }
    });
  });

  describe('[IXDB] reconciliation against the test database', function () {
    if (process.env.STORAGE_ENGINE === 'sqlite') {
      // SQLite matrix: PG is not the base engine — reconciler is a PG-only capability.
      it.skip('[IX10] skipped under SQLite matrix', () => {});
      return;
    }

    let db;
    before(async () => {
      const config = await getConfig();
      const pgSettings = config.get('storages:engines:postgresql');
      const { _internals } = require('../engines/postgresql/src/_internals.ts');
      if (typeof _internals.getLogger !== 'function') {
        _internals.set('getLogger', () => noopLogger);
      }
      const { DatabasePG } = require('../engines/postgresql/src/DatabasePG.ts');
      db = new DatabasePG({
        host: pgSettings.host,
        port: pgSettings.port,
        database: pgSettings.database,
        user: pgSettings.user,
        password: pgSettings.password,
        max: 2
      });
      await db.query('SELECT 1'); // ensure connection + schema
    });
    after(async () => {
      if (db == null) return;
      // leave no pryv_cq_* indexes behind
      await reconcileContentIndexes(db, [], noopLogger);
      await db.close();
    });

    async function listCqIndexes () {
      const res = await db.query(
        "SELECT indexname FROM pg_indexes WHERE tablename = 'events' AND indexname LIKE 'pryv_cq_%' ORDER BY indexname");
      return res.rows.map((r) => r.indexname);
    }

    async function listCqStatistics () {
      const res = await db.query(`
        SELECT s.stxname AS name, pg_get_statisticsobjdef(s.oid) AS def
        FROM pg_statistic_ext s JOIN pg_class t ON t.oid = s.stxrelid
        WHERE t.relname = 'events' AND s.stxname LIKE 'pryv\\_cq\\_%' ORDER BY s.stxname`);
      return res.rows;
    }

    it('[IX14] creates declared indexes and statistics, keeps them on re-run, drops on undeclare', async () => {
      const declarations = [
        { field: 'content', path: 'drug.codes.atc', types: ['medication/exposure-assertion-v1'] },
        { field: 'clientData', path: 'related' }
      ];
      const first = await reconcileContentIndexes(db, declarations, noopLogger);
      assert.strictEqual(first.created.length, 6); // 2 indexes + 1 statistics object per declaration
      assert.deepStrictEqual(await listCqIndexes(), first.created.filter((n) => !n.endsWith('_st')).sort());
      assert.deepStrictEqual((await listCqStatistics()).map((s) => s.name), first.created.filter((n) => n.endsWith('_st')).sort());

      const second = await reconcileContentIndexes(db, declarations, noopLogger);
      assert.strictEqual(second.created.length, 0);
      assert.strictEqual(second.dropped.length, 0);
      assert.strictEqual(second.kept.length, 6);

      const third = await reconcileContentIndexes(db, [declarations[0]], noopLogger);
      assert.strictEqual(third.dropped.length, 3);
      assert.strictEqual(third.kept.length, 3);

      const cleanup = await reconcileContentIndexes(db, [], noopLogger);
      assert.strictEqual(cleanup.dropped.length, 3);
      assert.deepStrictEqual(await listCqIndexes(), []);
      assert.deepStrictEqual(await listCqStatistics(), []);
    });

    it('[IX17] an index of the earlier shape is dropped only once its replacement is built', async function () {
      this.timeout(20000);
      const declaration = { field: 'clientData', path: 'sourceKey' };
      const base = buildIndexStatements(declaration)[0].name.slice(0, -3);
      const value = '(client_data #> \'{"sourceKey"}\')';
      // The shape earlier versions built for this declaration
      await db.query(`CREATE INDEX IF NOT EXISTS ${base}_jb ON events ((${value})) WHERE ${value} IS NOT NULL`);
      await db.query(`CREATE INDEX IF NOT EXISTS ${base}_tx ON events (((client_data #>> '{"sourceKey"}')) text_pattern_ops) WHERE ${value} IS NOT NULL`);
      const sent = [];
      const spy = {
        connectDedicated: async (name) => {
          const client = await db.connectDedicated(name);
          return { query: (sql, params) => { sent.push(sql); return client.query(sql, params); }, end: () => client.end() };
        }
      };
      try {
        const summary = await reconcileContentIndexes(spy, [declaration], noopLogger);
        assert.deepStrictEqual([...summary.dropped].sort(), [base + '_jb', base + '_tx']);
        const at = (start) => sent.findIndex((sql) => sql.startsWith(start));
        const created = at(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${base}_tp `);
        assert.ok(at(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${base}_ju `) >= 0 && created >= 0, sent.join('\n'));
        for (const old of ['_jb', '_tx']) {
          assert.ok(at(`DROP INDEX CONCURRENTLY IF EXISTS "${base}${old}"`) > created, `${old} dropped after the new indexes are built:\n` + sent.join('\n'));
        }
        assert.deepStrictEqual(await listCqIndexes(), [base + '_ju', base + '_tp']);
        const valid = await db.query("SELECT bool_and(i.indisvalid) AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname LIKE 'pryv\\_cq\\_%'");
        assert.strictEqual(valid.rows[0].valid, true);
      } finally {
        await reconcileContentIndexes(db, [], noopLogger);
      }
    });

    it('[IX18] a statistics object on the value of a declared path, none on the root', async () => {
      const nested = await reconcileContentIndexes(db, [{ field: 'clientData', path: 'sourceKey' }], noopLogger);
      const statistics = await listCqStatistics();
      assert.strictEqual(statistics.length, 1);
      assert.match(statistics[0].name, /^pryv_cq_[0-9a-f]{12}_st$/);
      assert.ok(nested.created.includes(statistics[0].name));
      assert.match(statistics[0].def, /ON \(client_data #> '\{sourceKey\}'::text\[\]\) FROM events/);

      const root = await reconcileContentIndexes(db, [{ field: 'clientData', path: '$' }], noopLogger);
      assert.deepStrictEqual(await listCqStatistics(), []);
      assert.ok(root.dropped.includes(statistics[0].name), 'undeclared: dropped');
      // The root value is a plain column: PostgreSQL takes no statistics object
      // on it alone, its column statistics serve.
      await assert.rejects(() => db.query('CREATE STATISTICS pryv_cq_ix18root ON (client_data) FROM events'), /at least 2 columns/);
      await reconcileContentIndexes(db, [], noopLogger);
    });

    it('[IX11] declared indexes are valid and usable', async () => {
      await reconcileContentIndexes(db, [{ path: 'drug.codes.atc' }], noopLogger);
      const res = await db.query(`
        SELECT c.relname AS name, i.indisvalid AS valid
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        WHERE t.relname = 'events' AND c.relname LIKE 'pryv_cq_%'`);
      assert.strictEqual(res.rows.length, 2);
      for (const row of res.rows) assert.strictEqual(row.valid, true, `${row.name} should be valid`);
      await reconcileContentIndexes(db, [], noopLogger);
    });

    const LOCK_KEY = 0x70726371;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    it('[IX15] one reconciliation at a time across processes: a run waits for the advisory lock another session holds', async function () {
      this.timeout(20000);
      const holder = await db.connectDedicated('ix15 holder');
      let run;
      try {
        await holder.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
        let settled = false;
        run = reconcileContentIndexes(db, [], noopLogger).finally(() => { settled = true; });
        await sleep(1500);
        assert.strictEqual(settled, false, 'the run waits while the lock is held');
        await holder.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
        await run;
      } finally {
        await holder.end();
        await run?.catch(() => {});
      }
    });

    it('[IX16] an index another session is still building is left alone, neither dropped nor waited for', async function () {
      this.timeout(30000);
      const name = 'pryv_cq_ix16build';
      const blocker = await db.connectDedicated('ix16 blocker');
      const builder = await db.connectDedicated('ix16 builder');
      let build;
      let outcome;
      try {
        // A snapshot older than the build keeps it in its last phase, the
        // index invalid meanwhile.
        await blocker.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await blocker.query('SELECT count(*) FROM events');
        build = builder.query(`CREATE INDEX CONCURRENTLY ${name} ON events (type)`);
        build.catch(() => {});
        for (let i = 0; i < 100; i++) {
          const res = await db.query('SELECT 1 FROM pg_stat_progress_create_index p JOIN pg_class c ON c.oid = p.index_relid WHERE c.relname = $1', [name]);
          if (res.rows.length > 0) break;
          await sleep(100);
        }
        outcome = await Promise.race([
          reconcileContentIndexes(db, [], noopLogger).then((summary) => ({ summary })),
          sleep(8000).then(() => ({ timedOut: true }))
        ]);
        const still = await db.query('SELECT 1 FROM pg_class WHERE relname = $1', [name]);
        assert.ok(!outcome.timedOut, 'the reconciliation waited on the build in progress');
        assert.deepStrictEqual(outcome.summary.building, [name]);
        assert.ok(!outcome.summary.dropped.includes(name));
        assert.strictEqual(still.rows.length, 1, 'the index being built is still there');
      } finally {
        await blocker.query('COMMIT').catch(() => {});
        await build?.catch(() => {});
        await blocker.end();
        await builder.end();
        await db.query(`DROP INDEX IF EXISTS ${name}`);
      }
    });

    it('[IX12] rejects a non-array declaration', async () => {
      await assert.rejects(() => reconcileContentIndexes(db, { path: 'a' }, noopLogger), /expected an array/);
    });

    it('[IX13] only names carrying the literal prefix are managed, and they are dropped whatever their case', async () => {
      async function indexExists (name) {
        const res = await db.query('SELECT 1 FROM pg_class WHERE relname = $1', [name]);
        return res.rows.length > 0;
      }
      // `_` is a LIKE wildcard: this name is not one of ours
      await db.query('CREATE INDEX IF NOT EXISTS pryvXcqXforeign ON events (type)');
      // ours (prefix), but needs quoting to be named exactly
      await db.query('CREATE INDEX IF NOT EXISTS "pryv_cq_Stray" ON events (type)');
      try {
        const summary = await reconcileContentIndexes(db, [], noopLogger);
        assert.ok(!summary.dropped.includes('pryvxcqxforeign'), JSON.stringify(summary));
        assert.strictEqual(await indexExists('pryvxcqxforeign'), true, 'a foreign index is left alone');
        assert.ok(summary.dropped.includes('pryv_cq_Stray'), JSON.stringify(summary));
        assert.strictEqual(await indexExists('pryv_cq_Stray'), false, 'an undeclared index of ours is dropped');
      } finally {
        await db.query('DROP INDEX IF EXISTS pryvXcqXforeign');
        await db.query('DROP INDEX IF EXISTS "pryv_cq_Stray"');
      }
    });
  });
});
