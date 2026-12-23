/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, assert, cuid, config */

/**
 * [ACCL] `bin/audit-chain.js verify`: the report, its exit codes, and the
 * proof that it opens the audit store read-only (the SQLite file unchanged
 * byte for byte, no table created; on PostgreSQL a role holding SELECT only
 * suffices, and a database without the chain's tables keeps none).
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../../bin/audit-chain.js');
const REPO_ROOT = path.resolve(__dirname, '../../../../');

describe('[ACCL] bin/audit-chain.js verify', function () {
  this.timeout(120_000);
  let storages, auditStorage, engine, tmpDir, configFile;

  function auditRow (id, time) {
    return {
      id,
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-cli-test', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', n: id }
    };
  }

  /** The configuration of the child: this process's engine settings, as a file. */
  function writeConfig (engineOverrides = {}) {
    const file = path.join(tmpDir, 'config-' + cuid() + '.yml');
    const engines = { [engine]: { ...config.get('storages:engines:' + engine), ...engineOverrides } };
    // JSON is YAML.
    fs.writeFileSync(file, JSON.stringify({ storages: { audit: { engine }, engines } }));
    return file;
  }

  /**
   * The child's environment: the engine settings come from the config file
   * (environment variables would override it, as CI sets the connection
   * there). The settings the file leaves out are this process's.
   */
  function childEnv (file) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('storages__engines__') && k !== 'DATABASE_URL'));
    return { ...env, ...childStorageEngineEnv({ configFile: file }) };
  }

  function runCli (args, file = configFile) {
    const res = spawnSync('node', [CLI, ...args, '--config', file], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      env: childEnv(file)
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  }

  function runCliAsync (args) {
    return new Promise((resolve, reject) => {
      const child = spawn('node', [CLI, ...args, '--config', configFile], { cwd: REPO_ROOT, env: childEnv(configFile) });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('exit', (status) => resolve({ status, stdout, stderr }));
    });
  }

  async function chainedTrail (n = 4, prefix = 'accl') {
    const userId = prefix + '-' + cuid();
    const db = await auditStorage.forUser(userId);
    const t0 = Math.floor(Date.now() / 1000) - 600;
    const ids = [];
    for (let i = 0; i < n; i++) {
      const id = cuid();
      const p = await db.createEvent(auditRow(id, t0 + i));
      assert.strictEqual(p?.seq, i + 1, 'chained');
      ids.push(id);
    }
    return { userId, db, ids };
  }

  const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

  before(async function () {
    await initTests();
    await initCore();
    storages = require('storages');
    auditStorage = storages.auditStorage;
    if (auditStorage == null || typeof auditStorage.useAuditChain !== 'function') return this.skip();
    engine = config.get('storages:audit:engine');
    auditStorage.useAuditChain(true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'accl-'));
    configFile = writeConfig();
  });

  after(function () {
    if (tmpDir) {
      fs.chmodSync(tmpDir, 0o700);
      for (const e of fs.readdirSync(tmpDir, { recursive: true, withFileTypes: true })) {
        if (e.isDirectory()) fs.chmodSync(path.join(e.parentPath, e.name), 0o700);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[ACCL1] an untouched trail: exit 0, the read-only statement in the text and in the json', async () => {
    const { userId } = await chainedTrail();
    let res = runCli(['verify', '--user', userId]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^audit chain verify: store opened read-only: nothing created or changed$/m);
    assert.match(res.stdout, new RegExp(`trail ${userId}: PASS \\(4 rows: 4 in the chain, head at seq 4\\)`));
    res = runCli(['verify', '--user', userId, '--json']);
    assert.strictEqual(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.readOnly, true);
    assert.strictEqual(report.engine, engine);
    assert.strictEqual(report.result, 'pass');
    assert.deepStrictEqual(report.trails.map((t) => [t.userId, t.status]), [[userId, 'pass']]);
  });

  it('[ACCL2] a record edited: exit 1, row-mismatch at its seq', async () => {
    const { userId, db, ids } = await chainedTrail();
    const stored = (await db.auditChainRows(1, 1))[0].event;
    await db.updateEvent(ids[1], { ...stored, content: { action: 'events.get', n: 'edited' } });
    let res = runCli(['verify', '--user', userId, '--json']);
    assert.strictEqual(res.status, 1, res.stderr);
    const t = JSON.parse(res.stdout).trails[0];
    assert.deepStrictEqual(t.findings.map((f) => [f.level, f.class, f.seq, f.eventId]), [['FAIL', 'row-mismatch', 2, ids[1]]]);
    res = runCli(['verify', '--user', userId]);
    assert.strictEqual(res.status, 1);
    assert.match(res.stdout, /FAIL row-mismatch at seq 2: /);
    assert.match(res.stdout, /result: FAIL/);
  });

  it('[ACCL3] could not run: exit 2 (unknown trail, a bad time, no command)', () => {
    let res = runCli(['verify', '--user', 'no-such-trail-' + cuid()]);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /no audit trail in this store for/);
    res = runCli(['verify', '--chain-since', 'not-a-time']);
    assert.strictEqual(res.status, 2);
    // A time without its zone means two instants on two hosts: refused.
    for (const noZone of ['2026-12-01T10:00', '2026-12-01', '2026-12-01T10:00:00.000']) {
      res = runCli(['verify', '--chain-since', noZone]);
      assert.strictEqual(res.status, 2, noZone);
      assert.match(res.stderr, /with its zone/);
    }
    res = runCli(['verify', '--chain-since', '2026-12-01T10:00:00+01:00', '--user', 'no-such-trail-' + cuid()]);
    assert.doesNotMatch(res.stderr, /with its zone/, 'an offset is a zone');
    assert.match(res.stderr, /no audit trail in this store for/);
    res = runCli([]);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /Usage:/);
  });

  it('[ACCL4] --chain-since: a record written outside the chain after it fails, before it does not', async () => {
    const { userId, db } = await chainedTrail(2);
    const time = Date.now() / 1000 + 5;
    auditStorage.useAuditChain(false);
    try {
      await db.createEvent(auditRow(cuid(), time));
    } finally {
      auditStorage.useAuditChain(true);
    }
    // After the chain's start: a failure in any case.
    let res = runCli(['verify', '--user', userId, '--json']);
    assert.strictEqual(res.status, 1);
    // A trail written with the chain off: a warning, a failure under --chain-since.
    const off = 'accl-off-' + cuid();
    const offDb = await auditStorage.forUser(off);
    auditStorage.useAuditChain(false);
    try {
      await offDb.createEvent(auditRow(cuid(), time));
    } finally {
      auditStorage.useAuditChain(true);
    }
    res = runCli(['verify', '--user', off]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp(`trail ${off}: NOT CHAINED: 1 rows, none protected`));
    assert.match(res.stdout, /0 chained \(0 passed, 0 failed\), 1 NOT chained/);
    assert.match(res.stdout, /^result: NOTHING VERIFIED/m);
    res = runCli(['verify', '--user', off, '--chain-since', new Date((time - 60) * 1000).toISOString()]);
    assert.strictEqual(res.status, 1);
    assert.match(res.stdout, /FAIL unchained-row x 1/);
    res = runCli(['verify', '--user', off, '--chain-since', new Date((time + 60) * 1000).toISOString()]);
    assert.strictEqual(res.status, 0);
  });

  it('[ACCL12] an account\'s trail cut by its retention: verified from its prune anchor and counted; --no-account-cuts fails it (unexpected-cut)', async () => {
    const { pruneTrail, accountTrailKind, ACCOUNT_PRUNED_METHOD_ID } = require('audit/src/trailRetention.ts');
    // Six records written 40 days ago, the two oldest cut by hand.
    const userId = 'accl-cut-' + cuid();
    const db = await auditStorage.forUser(userId);
    const t0 = Math.floor(Date.now() / 1000) - 40 * 86400;
    for (let i = 0; i < 6; i++) await db.createEvent(auditRow(cuid(), t0 + i));
    const cut = await pruneTrail(accountTrailKind(userId), {
      retentionDays: null,
      before: t0 + 1.5,
      trigger: 'cli',
      trail: db,
      state: null,
      coreId: 'accl',
      logger: { info () {}, warn () {}, error () {} },
      record: async (record) => {
        await db.createEvent({ ...auditRow(cuid(), t0 + 10), streamIds: ['action-' + ACCOUNT_PRUNED_METHOD_ID], content: { action: ACCOUNT_PRUNED_METHOD_ID, record } });
        return true;
      }
    });
    assert.deepStrictEqual([cut.status, cut.removed], ['pruned', 2]);
    let res = runCli(['verify', '--user', userId]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /INFO verified from the prune anchor at seq 2 /);
    assert.match(res.stdout, /^trails verified from a prune anchor: 1 \(signed by a key given: 0, unsigned or unknown key: 1\)$/m);
    res = runCli(['verify', '--user', userId, '--json']);
    assert.deepStrictEqual(JSON.parse(res.stdout).cutTrails, { count: 1, signedByKeyGiven: 0, unsignedOrUnknownKey: 1 });
    res = runCli(['verify', '--user', userId, '--no-account-cuts']);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /FAIL unexpected-cut at seq 2: /);
    res = runCli(['keygen', '--no-account-cuts']);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /--no-account-cuts is not an option of keygen/);
  });

  describe('on SQLite', function () {
    before(function () {
      if (engine !== 'sqlite') this.skip();
    });

    it('[ACCL5] the audit file is byte for byte the same after verify, untouched or tampered', async () => {
      const { userId, ids } = await chainedTrail();
      auditStorage.closeUser(userId); // the server's handle closed: the file at rest
      const file = auditStorage.existingPathForUser(userId);
      let before = sha256(file);
      let res = runCli(['verify', '--user', userId]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.strictEqual(sha256(file), before, 'unchanged by a passing verify');
      const again = await auditStorage.forUser(userId);
      const stored = (await again.auditChainRows(0, 1))[0].event;
      await again.updateEvent(ids[0], { ...stored, description: 'edited' });
      auditStorage.closeUser(userId);
      before = sha256(file);
      res = runCli(['verify', '--user', userId]);
      assert.strictEqual(res.status, 1);
      assert.strictEqual(sha256(file), before, 'unchanged by a failing verify');
    });

    it('[ACCL6] a file without the chain\'s tables: no-chain (absent), exit 0, and still without them', async () => {
      const userId = 'accl-notables-' + cuid();
      const db = await auditStorage.forUser(userId);
      auditStorage.useAuditChain(false);
      try {
        await db.createEvent(auditRow(cuid(), Date.now() / 1000));
      } finally {
        auditStorage.useAuditChain(true);
      }
      for (const table of ['audit_chain', 'audit_chain_head', 'audit_checkpoints']) db.db.prepare(`DROP TABLE ${table}`).run();
      auditStorage.closeUser(userId);
      const file = auditStorage.existingPathForUser(userId);
      const before = sha256(file);
      const res = runCli(['verify', '--user', userId, '--json']);
      assert.strictEqual(res.status, 0, res.stderr);
      const t = JSON.parse(res.stdout).trails[0];
      assert.deepStrictEqual(t.findings.map((f) => [f.class, f.sidecarTables]), [['no-chain', 'absent']]);
      assert.strictEqual(sha256(file), before);
      const SQLite3 = require('better-sqlite3');
      const ro = new SQLite3(file, { readonly: true });
      try {
        const tables = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'audit_%'").all();
        assert.deepStrictEqual(tables, [], 'no table created');
      } finally {
        ro.close();
      }
    });

    it('[ACCL7] a read-only directory (file closed cleanly, and copied while open): verified, or store-unreadable with the remedy; never written', async function () {
      const outcomes = [];
      for (const whileOpen of [false, true]) {
        const { userId, db } = await chainedTrail(3, 'accl-ro');
        const src = auditStorage.existingPathForUser(userId);
        const base = path.join(tmpDir, 'ro-' + cuid());
        const userDir = path.join(base, userId.slice(-1), userId.slice(-2, -1), userId.slice(-3, -2), userId);
        fs.mkdirSync(userDir, { recursive: true });
        if (whileOpen) {
          // A write the server's handle keeps in its WAL, then the three files copied as they are.
          await db.createEvent(auditRow(cuid(), Date.now() / 1000));
          for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(src + suffix)) fs.copyFileSync(src + suffix, path.join(userDir, path.basename(src) + suffix));
        } else {
          auditStorage.closeUser(userId);
          fs.copyFileSync(src, path.join(userDir, path.basename(src)));
        }
        const copy = path.join(userDir, path.basename(src));
        const listing = () => fs.readdirSync(userDir).sort();
        const before = { hash: sha256(copy), files: listing() };
        fs.chmodSync(userDir, 0o555);
        let res;
        try {
          res = runCli(['verify', '--user', userId, '--json'], writeConfig({ path: base }));
        } finally {
          fs.chmodSync(userDir, 0o755);
        }
        assert.ok(res.status === 0 || res.status === 2, 'exit ' + res.status + ': ' + res.stdout + res.stderr);
        if (res.status === 2) {
          const t = JSON.parse(res.stdout).trails[0];
          assert.strictEqual(t.findings[0].class, 'store-unreadable');
          assert.match(t.findings[0].remedy, /writable scratch directory/);
        } else {
          assert.strictEqual(JSON.parse(res.stdout).trails[0].status, 'pass');
        }
        assert.strictEqual(sha256(copy), before.hash, 'the file is not written');
        assert.deepStrictEqual(listing(), before.files, 'nothing created in the directory');
        outcomes.push((whileOpen ? 'copied while open' : 'closed cleanly') + ': exit ' + res.status);
      }
      this.test.title += ' [' + outcomes.join('; ') + ']';
    });

    it('[ACCL11] a users\' directory that does not exist: exit 2, never an empty store', () => {
      const res = runCli(['verify'], writeConfig({ path: path.join(tmpDir, 'no-such-dir-' + cuid()) }));
      assert.strictEqual(res.status, 2, res.stdout + res.stderr);
      assert.match(res.stderr, /does not exist/);
      assert.strictEqual(res.stdout, '');
    });

    it('[ACCL8] verify while the server writes the same trail: no false finding', async () => {
      const { userId, db } = await chainedTrail(3);
      const state = { stop: false, written: 0 };
      const loop = (async () => {
        while (!state.stop) {
          await db.createEvent(auditRow(cuid(), Date.now() / 1000));
          state.written++;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      })();
      let results;
      try {
        results = await Promise.all([runCliAsync(['verify', '--user', userId, '--json']), runCliAsync(['verify', '--user', userId, '--json'])]);
      } finally {
        state.stop = true;
        await loop;
      }
      assert.ok(state.written > 0, 'records were written meanwhile');
      for (const res of results) {
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        assert.strictEqual(JSON.parse(res.stdout).trails[0].status, 'pass');
      }
    });
  });

  describe('on PostgreSQL', function () {
    let pg;
    const pgConfig = () => config.get('storages:engines:postgresql');
    async function client (overrides = {}) {
      const { Client } = require('pg');
      const c = new Client({ ...pgConfig(), password: pgConfig().password || undefined, ...overrides });
      await c.connect();
      return c;
    }

    before(async function () {
      if (engine !== 'postgresql') return this.skip();
      pg = await client();
    });
    after(async () => { if (pg != null) await pg.end(); });

    it('[ACCL9] a role holding SELECT on the audit tables only suffices', async function () {
      const { userId, db, ids } = await chainedTrail();
      const role = 'accl_ro_' + cuid().slice(-10).toLowerCase();
      const password = 'p' + cuid();
      // A role that may create roles: the test's own, else the one named by
      // PRYV_TEST_PG_ADMIN_USER (the CI, where the test's role holds no
      // CREATEROLE), else (a local server set up by `initdb`) the superuser
      // named after the system user.
      const candidates = [async () => pg];
      if (process.env.PRYV_TEST_PG_ADMIN_USER) {
        candidates.push(async () => await client({ user: process.env.PRYV_TEST_PG_ADMIN_USER, password: process.env.PRYV_TEST_PG_ADMIN_PASSWORD || undefined }));
      }
      candidates.push(async () => await client({ user: os.userInfo().username, password: undefined }));
      let admin = null;
      for (const connect of candidates) {
        let c = null;
        try {
          c = await connect();
          await c.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
          admin = c;
          break;
        } catch (err) {
          if (c != null && c !== pg) await c.end().catch(() => {});
        }
      }
      if (admin == null) return this.skip(); // no role here may create roles (CREATEROLE)
      try {
        await admin.query(`GRANT CONNECT ON DATABASE "${pgConfig().database}" TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await admin.query(`GRANT SELECT ON audit_events, audit_chain, audit_chain_head, audit_checkpoints TO ${role}`);
        const file = writeConfig({ user: role, password });
        let res = runCli(['verify', '--user', userId, '--json'], file);
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        assert.strictEqual(JSON.parse(res.stdout).trails[0].status, 'pass');
        const stored = (await db.auditChainRows(2, 1))[0].event;
        await db.updateEvent(ids[2], { ...stored, type: 'audit-log/edited' });
        res = runCli(['verify', '--user', userId, '--json'], file);
        assert.strictEqual(res.status, 1, res.stderr);
        assert.deepStrictEqual(JSON.parse(res.stdout).trails[0].findings.map((f) => [f.class, f.seq]), [['row-mismatch', 3]]);
      } finally {
        await admin.query(`REVOKE ALL ON audit_events, audit_chain, audit_chain_head, audit_checkpoints FROM ${role}`);
        await admin.query(`REVOKE ALL ON SCHEMA public FROM ${role}`);
        await admin.query(`REVOKE ALL ON DATABASE "${pgConfig().database}" FROM ${role}`);
        await admin.query(`DROP ROLE ${role}`);
        if (admin !== pg) await admin.end();
      }
    });

    it('[ACCL10] a database without the chain\'s tables: every trail no-chain (absent), exit 0, and none created', async function () {
      const database = 'pryv-node-test-accl-' + cuid().slice(-8).toLowerCase();
      try {
        await pg.query(`CREATE DATABASE "${database}"`);
      } catch (err) {
        return this.skip(); // the test role may not create databases
      }
      let other;
      try {
        other = await client({ database });
        // The audit table as a release before the chain wrote it.
        await other.query('CREATE TABLE audit_events (user_id TEXT NOT NULL, eventid TEXT NOT NULL, head_id TEXT, stream_ids TEXT, time DOUBLE PRECISION, ' +
          'deleted DOUBLE PRECISION, end_time DOUBLE PRECISION, type TEXT, content JSONB, description TEXT, client_data JSONB, integrity TEXT, ' +
          'attachments JSONB, trashed BOOLEAN, created DOUBLE PRECISION, created_by TEXT, modified DOUBLE PRECISION, modified_by TEXT, PRIMARY KEY (user_id, eventid))');
        for (const [user, n] of [['old-a', 2], ['old-b', 1]]) {
          for (let i = 0; i < n; i++) {
            await other.query("INSERT INTO audit_events (user_id, eventid, stream_ids, time, type, content, trashed) VALUES ($1, $2, 'access-x ..', $3, 'audit-log/pryv-api', '{}', false)",
              [user, cuid(), 1765000000 + i]);
          }
        }
        let res = runCli(['verify', '--json'], writeConfig({ database }));
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        const report = JSON.parse(res.stdout);
        assert.deepStrictEqual(report.trails.map((t) => [t.userId, t.status, t.findings.map((f) => [f.class, f.sidecarTables, f.count])]),
          [['old-a', 'not-chained', [['no-chain', 'absent', 2]]], ['old-b', 'not-chained', [['no-chain', 'absent', 1]]]]);
        assert.deepStrictEqual(report.summary, { trails: 2, chained: 0, passed: 0, failed: 0, notChained: 2, notChainedFailed: 0, unreadable: 0, failFindings: 0, warnFindings: 2 });
        assert.strictEqual(report.result, 'nothing-verified');
        let tables = (await other.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows.map((r) => r.tablename);
        assert.deepStrictEqual(tables, ['audit_events'], 'no table created');

        // A head row left without the chain table: that trail was chained, it fails (never no-chain).
        await other.query('CREATE TABLE audit_chain_head (user_id TEXT PRIMARY KEY, seq BIGINT NOT NULL, row_hash TEXT NOT NULL, pre_chain_count BIGINT, ' +
          'started_ms BIGINT, last_checkpoint_seq BIGINT, last_checkpoint_ms BIGINT, updated_ms BIGINT NOT NULL)');
        await other.query("INSERT INTO audit_chain_head (user_id, seq, row_hash, pre_chain_count, started_ms, updated_ms) VALUES ('old-a', 5, $1, 0, 1765000000000, 1765000000000)",
          ['0'.repeat(64)]);
        res = runCli(['verify', '--json'], writeConfig({ database }));
        assert.strictEqual(res.status, 1, res.stdout + res.stderr);
        const oldA = JSON.parse(res.stdout).trails.find((t) => t.userId === 'old-a');
        assert.deepStrictEqual([oldA.chained, oldA.status], [true, 'fail']);
        assert.ok(oldA.findings.some((f) => f.class === 'head-mismatch' && f.seq === 5), JSON.stringify(oldA.findings));
        tables = (await other.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows.map((r) => r.tablename);
        assert.deepStrictEqual(tables, ['audit_chain_head', 'audit_events'], 'no table created');
      } finally {
        if (other != null) await other.end();
        await pg.query(`DROP DATABASE IF EXISTS "${database}"`);
      }
    });
  });
});
