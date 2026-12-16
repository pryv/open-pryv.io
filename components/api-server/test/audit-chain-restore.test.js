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
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * [ACRS] the audit chain through a backup and a restore (bin/backup.js): the
 * run records each account's chain summary in its manifest; the restore links
 * the records it imports (origin `restore`), states it in `account.restored`
 * and signs the head with a `restore` checkpoint; the trail then verifies.
 */

/* global initTests, initCore, getNewFixture, assert, cuid */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { getConfig } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const { childStorageEngineEnv } = require('test-helpers');
const { Deletion } = require('business/src/auth/deletion.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const ledger = require('business/src/erasureLedger/index.ts');
const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
const { createFilesystemBackupReader } = require('storages/interfaces/backup/index.ts');
const { verifyAuditTrail } = require('storages/interfaces/auditStorage/auditChainVerify.ts');
const { auditChainKeyId, checkpointSignatureValid } = require('storages/interfaces/auditStorage/auditChain.ts');
const { AuditCheckpointer, AuditAnchor, setAuditCheckpointer } = require('audit/src/auditCheckpoints.ts');

const CLI = path.resolve(__dirname, '../../../bin/backup.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');

function runCli (args, extraEnv = {}) {
  const env = { ...process.env, ...childStorageEngineEnv(), ...extraEnv };
  delete env.PRYV_BACKUP_PASSPHRASE;
  const res = spawnSync('node', [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 90000 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function assertOk (res, what) {
  assert.strictEqual(res.status, 0, what + '\n' + res.stdout + res.stderr);
}

describe('[ACRS] audit chain: backup and restore', function () {
  this.timeout(300000);

  let config, storageLayer, usersRepository, audit, auditStorage, platform, key, userLocalDirectory, tmpDir;
  const fixtures = [];
  const cleanups = [];

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    audit = require('audit').default;
    auditStorage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || config.get('audit:chain:active') !== true || typeof auditStorage?.useAuditChain !== 'function') this.skip();
    storageLayer = await getStorageLayer();
    usersRepository = await getUsersRepository();
    platform = await require('platform').getPlatform();
    key = ledger.ledgerKey(config);
    userLocalDirectory = require('storage').userLocalDirectory;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-chain-restore-'));
  });

  after(async function () {
    for (const u of cleanups) {
      try { await cleanUp(u); } catch (_e) { /* best-effort */ }
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const f of fixtures) {
      try { await f.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  function auditRow (action = 'mfa.recovered') {
    const now = Date.now() / 1000;
    return { streamIds: [':_audit:action-' + action], type: 'audit-log/mfa', time: now, created: now, createdBy: 'system', modified: now, modifiedBy: 'system', content: { action, source: { name: 'test' } } };
  }

  /** An account with `records` audit records (chained), not backed up yet. */
  async function account (records = 3) {
    const fx = getNewFixture();
    fixtures.push(fx);
    const username = uniqueName('acrs', 20);
    const fu = await fx.user(username);
    for (let i = 0; i < records; i++) await audit.eventForUser(fu.attrs.id, auditRow());
    const u = { id: fu.attrs.id, username, dir: path.join(tmpDir, username) };
    cleanups.push(u);
    return u;
  }

  async function backup (u, extra = []) {
    assertOk(runCli(['--output', u.dir, '--user', u.username, ...extra]), 'backup');
  }

  async function exists (u) {
    return (await usersRepository.getUserIdForUsername(u.username)) === u.id;
  }

  async function cleanUp (u) {
    const store = await getErasuresLocal();
    for (const id of [u.id, u.restoredAs].filter((x) => x != null)) {
      await store.delete(id);
      if (await usersRepository.getUserIdForUsername(u.username) === id) await new Deletion(null, storageLayer, config).eraseAccount({ id, username: u.username }, { teardown: false });
      await store.delete(id);
      await platform.deletePlatformKv(ledger.LEDGER_PREFIX + ledger.userIdHash(key, id));
      await auditStorage.deleteUser(id);
      await userLocalDirectory.deleteUserDirectory(id);
    }
  }

  async function erase (u) {
    await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
    assert.equal(await exists(u), false);
  }

  async function manifestEntry (u, id = u.id) {
    const reader = createFilesystemBackupReader(u.dir);
    try {
      return (await reader.readManifest()).users.find((e) => e.userId === id);
    } finally {
      await reader.close();
    }
  }

  /** Restores `u` in this process; resolves the orchestrator (its `restoreFacts` hold what a deferred record will say). `logger`: silent when not given. */
  async function orchestratorRestore (u, options, change = null, logger = null) {
    const o = await new RestoreOrchestrator().init();
    o.logger = logger ?? { debug () {}, info () {}, warn () {}, error () {} };
    const base = createFilesystemBackupReader(u.dir);
    const reader = change == null
      ? base
      : {
          async readManifest () { return change(await base.readManifest()); },
          openUser: (id) => base.openUser(id),
          readPlatformData: () => base.readPlatformData(),
          readServerMappings: () => base.readServerMappings(),
          close: () => base.close()
        };
    try {
      await o.restoreUser(u.id, reader, { skipPlatform: true, ...options });
      return o;
    } finally {
      await reader.close();
    }
  }

  async function trail (userId) {
    return await auditStorage.forUser(userId);
  }

  async function records (userId) {
    return (await (await trail(userId)).getEvents({ query: [], options: { limit: 1000, sort: { time: 1 } } })) ?? [];
  }

  async function restoreRecord (userId) {
    const found = (await records(userId)).filter((e) => e.content?.action === 'account.restored');
    assert.strictEqual(found.length, 1, JSON.stringify(found));
    return found[0];
  }

  /** The verifier on the trail as it is now (through the engine's read surface). */
  async function verify (userId, options = {}) {
    const t = await trail(userId);
    const reader = {
      sidecarTables: 'present',
      head: () => t.auditChainHead(),
      chainRows: (afterSeq, limit) => t.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => t.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await t.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => t.auditCheckpoints()
    };
    return await verifyAuditTrail(reader, userId, options);
  }
  const fails = (r) => r.findings.filter((f) => f.level === 'FAIL').map((f) => f.class + (f.seq != null ? '@' + f.seq : ''));

  async function chainOf (userId) {
    return await (await trail(userId)).auditChainRows(null, 10000);
  }

  async function withKeep (body) {
    const restore = require('test-helpers').injectTestConfigSnapshot({ audit: { onUserDelete: 'keep' } });
    try {
      await audit.reloadConfig();
      return await body();
    } finally {
      restore();
      await audit.reloadConfig();
    }
  }

  // Mutations caught: the import not linked (rows outside the chain, verify
  // FAILs); no summary in the manifest; no restore checkpoint; the record
  // without `auditChain`.
  it('[ACRS1] backup, erase, restore with bin/backup.js: the imported records linked as `restore`, the record says so, a `restore` checkpoint, and the trail verifies', async function () {
    const u = await account(3);
    const before = await (await trail(u.id)).auditChainHead();
    assert.ok(before?.seq >= 3, 'the account\'s records are chained');
    await backup(u);
    const entry = await manifestEntry(u);
    assert.deepStrictEqual({ headSeq: entry.auditChain.headSeq, headHash: entry.auditChain.headHash }, { headSeq: before.seq, headHash: before.rowHash },
      'the run\'s summary is the head after the export');
    assert.strictEqual(entry.auditChain.lastCheckpoint, null, 'hash-only: no checkpoint yet');
    const exported = entry.stats.audit;
    assert.ok(exported >= 3, JSON.stringify(entry.stats));
    await erase(u);
    assertOk(runCli(['--restore', u.dir, '--user', u.username, '--restore-erased']), 'restore');
    const chain = await chainOf(u.id);
    const restored = chain.filter((r) => r.origin === 'restore');
    assert.strictEqual(restored.length, exported, 'every imported record linked');
    assert.deepStrictEqual(restored.map((r) => r.seq), Array.from({ length: exported }, (_, i) => i + 1), 'from the genesis of the new trail');
    const record = await restoreRecord(u.id);
    assert.deepStrictEqual(record.content.record.auditChain, { imported: exported, linked: exported, firstSeq: 1, lastSeq: exported, source: entry.auditChain });
    const recordRow = chain.find((r) => r.eventId === record.id);
    assert.strictEqual(recordRow.origin, 'live', 'the record of the restore is chained after the import');
    const restoreCps = (await (await trail(u.id)).auditCheckpoints()).filter((c) => c.reason === 'restore');
    assert.strictEqual(restoreCps.length, 1, JSON.stringify(restoreCps));
    assert.ok(restoreCps[0].seq >= recordRow.seq, 'the checkpoint covers the record');
    assert.strictEqual(restoreCps[0].signature, null, 'unsigned without a key');
    const report = await verify(u.id);
    assert.deepStrictEqual(fails(report), []);
    assert.strictEqual(report.status, 'pass');
    assert.strictEqual(report.restoreRows, exported);
  });

  // Mutations caught: a second signing path (a checkpoint not signed by the
  // checkpointer's key, or not anchored); the checkpoint before the record.
  it('[ACRS2] the `restore` checkpoint goes through the process\'s checkpointer: signed with its key, anchored, and the trail verifies with the public key', async function () {
    const u = await account(2);
    await backup(u);
    await erase(u);
    const pair = crypto.generateKeyPairSync('ed25519');
    const anchorFile = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const anchor = new AuditAnchor({ file: anchorFile });
    const previous = setAuditCheckpointer(new AuditCheckpointer({ privateKey: pair.privateKey, anchor, everyRows: 1_000_000, everySeconds: 1_000_000 }));
    try {
      await orchestratorRestore(u, { restoreErased: true });
      await anchor.flush();
    } finally {
      setAuditCheckpointer(previous);
    }
    const record = await restoreRecord(u.id);
    const chain = await chainOf(u.id);
    const recordRow = chain.find((r) => r.eventId === record.id);
    const cp = (await (await trail(u.id)).auditCheckpoints()).find((c) => c.reason === 'restore');
    assert.ok(cp != null, 'stored');
    assert.strictEqual(cp.keyId, auditChainKeyId(pair.publicKey));
    assert.ok(checkpointSignatureValid(u.id, cp, pair.publicKey), 'signed by the checkpointer\'s key');
    assert.ok(cp.seq >= recordRow.seq);
    const lines = fs.readFileSync(anchorFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(lines.map((l) => [l.userId, l.seq, l.reason, l.signature]), [[u.id, cp.seq, 'restore', cp.signature]], 'anchored');
    const report = await verify(u.id, { publicKeys: new Map([[auditChainKeyId(pair.publicKey), pair.publicKey]]) });
    assert.deepStrictEqual(fails(report), []);
    assert.strictEqual(report.checkpoints.signatureVerified, 1);
  });

  // Mutation caught: an import that restarts or forks a kept chain.
  it('[ACRS3] under `keep`, a restore onto the kept trail continues its chain: the records already there skipped, the trail verifies', async function () {
    const u = await account(2);
    await backup(u);
    await withKeep(async () => {
      await erase(u);
      const head = await (await trail(u.id)).auditChainHead();
      await orchestratorRestore(u, { restoreErased: true });
      const record = await restoreRecord(u.id);
      assert.deepStrictEqual(record.content.record.auditChain, { imported: 0, linked: 0, firstSeq: null, lastSeq: null, source: (await manifestEntry(u)).auditChain });
      const chain = await chainOf(u.id);
      assert.deepStrictEqual(chain.map((r) => r.seq), Array.from({ length: chain.length }, (_, i) => i + 1), 'one chain');
      assert.ok(chain.every((r) => r.origin === 'live'), 'nothing imported, nothing restarted');
      assert.strictEqual((await (await trail(u.id)).auditChainHead()).startedMs, head.startedMs, 'the same chain');
      assert.deepStrictEqual(fails(await verify(u.id)), []);
    });
  });

  // Mutation caught: the summary of the first run kept for a chain of runs.
  it('[ACRS4] an incremental run set: every record of both runs linked once, the summary of the newest run, the trail verifies', async function () {
    const u = await account(2);
    await backup(u);
    for (let i = 0; i < 2; i++) await audit.eventForUser(u.id, auditRow('mfa.deactivatedByAdmin'));
    const head = await (await trail(u.id)).auditChainHead();
    await backup(u, ['--incremental']);
    const entry = await manifestEntry(u);
    assert.strictEqual(entry.auditChain.headSeq, head.seq, 'the newest run\'s summary');
    await erase(u);
    assertOk(runCli(['--restore', u.dir, '--user', u.username, '--restore-erased']), 'restore');
    const actions = (await records(u.id)).map((e) => e.content?.action);
    assert.strictEqual(actions.filter((a) => a === 'mfa.deactivatedByAdmin').length, 2, JSON.stringify(actions));
    const record = await restoreRecord(u.id);
    const chain = await chainOf(u.id);
    const restored = chain.filter((r) => r.origin === 'restore');
    assert.strictEqual(record.content.record.auditChain.imported, restored.length);
    assert.ok(restored.length >= 4, JSON.stringify(record.content.record.auditChain));
    assert.deepStrictEqual(record.content.record.auditChain.source, entry.auditChain);
    assert.deepStrictEqual(fails(await verify(u.id)), []);
  });

  // Mutations caught: a malformed summary copied into the record (both
  // checks removed); no `auditChain` without a summary. Which check each
  // assertion pins: the restore facts pin the orchestrator's
  // (`RestoreOrchestrator`, read before the record is written); the direct
  // call of `recordAccountRestored` pins the record's own (`accountAudit`).
  it('[ACRS5] a backup written without the summary (an older release), or with a malformed one: restored and linked, the record without `source`', async function () {
    const u = await account(2);
    await backup(u);
    const cases = {
      absent: (e) => { const { auditChain: _c, ...rest } = e; return rest; },
      malformed: (e) => ({ ...e, auditChain: { headSeq: -1, headHash: 'not a hash', note: 'free text' } })
    };
    for (const [name, change] of Object.entries(cases)) {
      const o = await orchestratorRestore(u, { overwrite: true, deferRestoredStamp: true }, (m) => ({ ...m, users: m.users.map((e) => e.userId === u.id ? change(e) : e) }));
      // The orchestrator's check: nothing of a malformed summary reaches the facts.
      assert.strictEqual('source' in o.restoreFacts.get(u.id).auditChain, false, name + ' (orchestrator)');
      await o.recordRestored([{ userId: u.id }]);
      const record = await restoreRecord(u.id);
      const chain = record.content.record.auditChain;
      assert.ok(chain.imported >= 2 && chain.firstSeq === 1 && chain.lastSeq === chain.imported, name + ': ' + JSON.stringify(chain));
      assert.strictEqual('source' in chain, false, name);
      assert.deepStrictEqual(fails(await verify(u.id)), [], name);
    }
    // A malformed last checkpoint alone is dropped, the head kept.
    await orchestratorRestore(u, { overwrite: true }, (m) => ({ ...m, users: m.users.map((e) => e.userId === u.id ? { ...e, auditChain: { ...e.auditChain, lastCheckpoint: { seq: 'x' } } } : e) }));
    const record = await restoreRecord(u.id);
    assert.deepStrictEqual(record.content.record.auditChain.source, { ...(await manifestEntry(u)).auditChain, lastCheckpoint: null });
    // The record's own check, on facts that did not go through the orchestrator.
    const { recordAccountRestored } = require('business/src/auth/accountAudit.ts');
    const v = await account(1);
    await recordAccountRestored(v.id, { snapshotMs: null, target: 'existing', auditChain: { imported: 1, linked: 1, firstSeq: 1, lastSeq: 1, source: { headSeq: 'x', headHash: 'free text' } } }, config);
    const direct = await restoreRecord(v.id);
    assert.deepStrictEqual(direct.content.record.auditChain, { imported: 1, linked: 1, firstSeq: 1, lastSeq: 1 }, 'accountAudit');
  });

  // Mutation caught: the genesis bound to the backed-up id (verify FAILs `genesis-mismatch` under the new id).
  it('[ACRS6] a restore under another user id: a chain of its own from its genesis, the source\'s summary in the record, the trail verifies', async function () {
    const u = await account(3);
    await backup(u);
    const entry = await manifestEntry(u);
    await erase(u);
    const target = cuid();
    u.restoredAs = target;
    await orchestratorRestore(u, { remapUserId: target, restoreErased: true });
    const record = await restoreRecord(target);
    assert.deepStrictEqual(record.content.record.auditChain, { imported: entry.stats.audit, linked: entry.stats.audit, firstSeq: 1, lastSeq: entry.stats.audit, source: entry.auditChain });
    const report = await verify(target);
    assert.deepStrictEqual(fails(report), []);
    assert.strictEqual(report.restoreRows, entry.stats.audit);
    let backedUpHead = null;
    try {
      backedUpHead = await (await trail(u.id)).auditChainHead();
    } catch (err) {
      // SQLite: the erased account's directory is not opened again.
      if (!/erased/.test(String(err?.message))) throw err;
    }
    assert.strictEqual(backedUpHead, null, 'nothing under the backed-up id');
  });

  /** A key file (mode 600) and its public key. */
  function keyFile () {
    const pair = crypto.generateKeyPairSync('ed25519');
    const file = path.join(tmpDir, 'key-' + cuid() + '.pem');
    fs.writeFileSync(file, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    return { file, publicKey: pair.publicKey, privateKey: pair.privateKey };
  }

  // Mutation caught: the anchor not flushed before bin/backup.js exits (the
  // slow command still running when the process ends: its line missing).
  it('[ACRS7] bin/backup.js --restore waits for the anchor of its `restore` checkpoints, and says how many anchor lines failed', async function () {
    const k = keyFile();
    const out = path.join(tmpDir, 'anchored-' + cuid() + '.jsonl');
    // A slow anchor command (under the anchor's 10 s limit): the line lands
    // well after the rest of the restore is done.
    const slow = [process.execPath, '-e', 'const fs = require("fs"); const d = fs.readFileSync(0); setTimeout(() => fs.appendFileSync(process.argv[1], d), 6000)', out];
    const env = (command) => ({ audit__chain__checkpoint__privateKeyFile: k.file, audit__chain__checkpoint__anchorCommand: JSON.stringify(command) });
    const u = await account(2);
    await backup(u);
    await erase(u);
    const res = runCli(['--restore', u.dir, '--user', u.username, '--restore-erased'], env(slow));
    assertOk(res, 'restore');
    const lines = (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n') : []).filter((l) => l !== '').map((l) => JSON.parse(l));
    const restoreLines = lines.filter((l) => l.userId === u.id && l.reason === 'restore');
    assert.strictEqual(restoreLines.length, 1, 'the restore checkpoint anchored before the process ended: ' + JSON.stringify(lines));
    const cp = (await (await trail(u.id)).auditCheckpoints()).find((c) => c.reason === 'restore');
    assert.deepStrictEqual([restoreLines[0].seq, restoreLines[0].signature], [cp.seq, cp.signature]);
    assert.ok(checkpointSignatureValid(u.id, cp, k.publicKey));
    assert.doesNotMatch(res.stderr, /anchor line\(s\) could not be written/);
    // A failing command: the restore stands (exit 0), the failure is said.
    const v = await account(1);
    await backup(v);
    await erase(v);
    const failing = runCli(['--restore', v.dir, '--user', v.username, '--restore-erased'], env([process.execPath, '-e', 'process.exit(3)']));
    assertOk(failing, 'restore with a failing anchor');
    assert.match(failing.stderr, /WARNING: [1-9][0-9]* audit checkpoint anchor line\(s\) could not be written/);
  });

  // Mutation caught: a real signed checkpoint dropped to null by the
  // summary's check (key id or signature format).
  it('[ACRS8] a signed last checkpoint at backup time: in the manifest as stored, then in the record\'s `source`', async function () {
    const k = keyFile();
    const previous = setAuditCheckpointer(new AuditCheckpointer({ privateKey: k.privateKey, everyRows: 1 }));
    let u;
    try {
      u = await account(2);
    } finally {
      setAuditCheckpointer(previous);
    }
    const stored = (await (await trail(u.id)).auditCheckpoints()).filter((c) => c.signature != null);
    assert.ok(stored.length >= 1, 'signed checkpoints at backup time');
    const last = stored.reduce((a, b) => (b.seq > a.seq ? b : a));
    await backup(u);
    const entry = await manifestEntry(u);
    assert.deepStrictEqual(entry.auditChain.lastCheckpoint, last, 'the manifest holds the stored checkpoint');
    assert.ok(checkpointSignatureValid(u.id, entry.auditChain.lastCheckpoint, k.publicKey));
    await erase(u);
    await orchestratorRestore(u, { restoreErased: true });
    const record = await restoreRecord(u.id);
    assert.deepStrictEqual(record.content.record.auditChain.source.lastCheckpoint, last, 'kept through the checks');
  });

  // Mutations caught: `imported: 0` (or no `auditChain`) after an import that
  // failed partway; an unknown count written as 0; no checkpoint then.
  it('[ACRS9] an audit import that fails partway: the record says what was imported and that it failed, the checkpoint is written; an engine that says nothing gives no count', async function () {
    const u = await account(3);
    await backup(u);
    const entry = await manifestEntry(u);
    const original = auditStorage.forUser;
    const withImport = (importAllEvents) => {
      auditStorage.forUser = async function (id) {
        const t = await original.call(auditStorage, id);
        if (id !== u.id) return t;
        return new Proxy(t, { get: (target, prop) => prop === 'importAllEvents' ? (rows) => importAllEvents(target, rows) : (typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) });
      };
    };
    try {
      // Fails after the first row, as an engine does: what it did attached.
      withImport(async (t, rows) => {
        const r = await t.importAllEvents(rows.slice(0, 1));
        throw Object.assign(new Error('injected row failure'), { importResult: r });
      });
      await erase(u);
      await orchestratorRestore(u, { restoreErased: true });
    } finally {
      auditStorage.forUser = original;
    }
    let record = await restoreRecord(u.id);
    assert.deepStrictEqual(record.content.record.auditChain, { imported: 1, linked: 1, firstSeq: 1, lastSeq: 1, failed: true, source: entry.auditChain });
    const cps = (await (await trail(u.id)).auditCheckpoints()).filter((c) => c.reason === 'restore');
    assert.strictEqual(cps.length, 1, 'the restore checkpoint is still written');
    assert.deepStrictEqual(fails(await verify(u.id)), []);
    // An engine that resolves nothing: no count, never 0.
    try {
      withImport(async (t, rows) => { await t.importAllEvents(rows); });
      await orchestratorRestore(u, { overwrite: true });
    } finally {
      auditStorage.forUser = original;
    }
    record = await restoreRecord(u.id);
    assert.deepStrictEqual(record.content.record.auditChain, { firstSeq: null, lastSeq: null, source: entry.auditChain });
  });

  /** A logger that keeps its WARN and ERROR lines. */
  function capturingLogger () {
    const warns = [];
    const errors = [];
    return { warns, errors, logger: { debug () {}, info () {}, warn (m) { warns.push(String(m)); }, error (m) { errors.push(String(m)); } } };
  }
  const claimWarns = (warns, id) => warns.filter((m) => m.startsWith(`Restore of user ${id}: the backup says the account's audit chain ended at seq `));
  /** The manifest with `claim` merged into the account's chain summary. */
  const withClaim = (u, claim) => (m) => ({ ...m, users: m.users.map((e) => e.userId === u.id ? { ...e, auditChain: { ...e.auditChain, ...claim } } : e) });
  const anotherHash = (h) => crypto.createHash('sha256').update('another head ' + h).digest('hex');

  // Mutations caught: the claim always read as found ((b), (c)); the hash not
  // compared ((b)); the `keep` condition dropped ((d)).
  it('[ACRSB] under `keep`, a restore under the account\'s own id onto its kept trail WARNs when the backup\'s claimed chain head is not in that trail; the restore and the record unchanged', async function () {
    // (a) The backup as written: no WARN.
    const a = await account(2);
    await backup(a);
    await withKeep(async () => {
      await erase(a);
      const c = capturingLogger();
      await orchestratorRestore(a, { restoreErased: true }, null, c.logger);
      assert.deepStrictEqual(claimWarns(c.warns, a.id), [], JSON.stringify(c.warns));
      assert.ok(await exists(a), 'restored');
    });
    // (b) Another hash at the claimed seq: one WARN, the account restored, the
    // record's `source` is the claim as changed.
    const b = await account(2);
    await backup(b);
    const bEntry = await manifestEntry(b);
    const bClaim = { headHash: anotherHash(bEntry.auditChain.headHash) };
    await withKeep(async () => {
      await erase(b);
      const c = capturingLogger();
      await orchestratorRestore(b, { restoreErased: true }, withClaim(b, bClaim), c.logger);
      const w = claimWarns(c.warns, b.id);
      assert.strictEqual(w.length, 1, JSON.stringify(c.warns));
      assert.match(w[0], /another record at that seq/);
      assert.ok(w[0].includes(`verify --user ${b.id}`), w[0]);
      assert.ok(await exists(b), 'restored');
      assert.deepStrictEqual((await restoreRecord(b.id)).content.record.auditChain.source, { ...bEntry.auditChain, ...bClaim });
    });
    // (c) A claimed head above the kept one: one WARN.
    const cu = await account(2);
    await backup(cu);
    const cEntry = await manifestEntry(cu);
    const cClaim = { headSeq: cEntry.auditChain.headSeq + 1000 };
    await withKeep(async () => {
      await erase(cu);
      const c = capturingLogger();
      await orchestratorRestore(cu, { restoreErased: true }, withClaim(cu, cClaim), c.logger);
      const w = claimWarns(c.warns, cu.id);
      assert.strictEqual(w.length, 1, JSON.stringify(c.warns));
      assert.match(w[0], /the kept chain ends at seq [0-9]+/);
      assert.ok(await exists(cu), 'restored');
      assert.deepStrictEqual((await restoreRecord(cu.id)).content.record.auditChain.source, { ...cEntry.auditChain, ...cClaim });
    });
    // (d) The changed manifest of (b) under `erase`, with overwrite: the trail
    // is removed and started again, nothing to compare with, no WARN.
    const d = await account(2);
    await backup(d);
    const dEntry = await manifestEntry(d);
    const dClaim = { headHash: anotherHash(dEntry.auditChain.headHash) };
    const c = capturingLogger();
    await orchestratorRestore(d, { overwrite: true }, withClaim(d, dClaim), c.logger);
    assert.deepStrictEqual(claimWarns(c.warns, d.id), [], JSON.stringify(c.warns));
    assert.deepStrictEqual((await restoreRecord(d.id)).content.record.auditChain.source, { ...dEntry.auditChain, ...dClaim });
  });

  const outsideChainErrors = (errors, id) => errors.filter((m) => m.startsWith(`The audit record of the restore of user ${id} was written outside the audit chain`));

  // Mutations caught: the record's place in the chain not asked (read as
  // chained); a retry that writes a second record.
  it('[ACRSA] an `account.restored` record written outside the audit chain: the restore stands, one record, one ERROR naming the account and the checkpoint, and verify reports the record', async function () {
    const u = await account(2);
    await backup(u);
    await erase(u);
    // Control: a restore as is logs no such line.
    const control = capturingLogger();
    await orchestratorRestore(u, { restoreErased: true }, null, control.logger);
    assert.deepStrictEqual(outsideChainErrors(control.errors, u.id), [], JSON.stringify(control.errors));
    // The record of the restore written outside the chain (the engine's
    // unchained insert), as a chain step that fell back does.
    const original = auditStorage.forUser;
    auditStorage.forUser = async function (id) {
      const t = await original.call(auditStorage, id);
      if (id !== u.id) return t;
      const createEvent = async (e) => {
        if (e?.content?.action !== 'account.restored') return await t.createEvent(e);
        await t.createEventSync(e);
      };
      return new Proxy(t, { get: (target, prop) => prop === 'createEvent' ? createEvent : (typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) });
    };
    const c = capturingLogger();
    try {
      await orchestratorRestore(u, { overwrite: true }, null, c.logger);
    } finally {
      auditStorage.forUser = original;
    }
    assert.ok(await exists(u), 'restored');
    const record = await restoreRecord(u.id);
    const chain = await chainOf(u.id);
    assert.strictEqual(chain.find((r) => r.eventId === record.id), undefined, 'the record is outside the chain');
    const cps = (await (await trail(u.id)).auditCheckpoints()).filter((cp) => cp.reason === 'restore');
    assert.strictEqual(cps.length, 1, JSON.stringify(cps));
    assert.strictEqual(cps[0].seq, record.content.record.auditChain.lastSeq, 'the checkpoint at the last imported seq');
    const errors = outsideChainErrors(c.errors, u.id);
    assert.strictEqual(errors.length, 1, JSON.stringify(c.errors));
    assert.ok(errors[0].includes(`the restore checkpoint (seq ${cps[0].seq}) does not cover it`), errors[0]);
    assert.ok(errors[0].includes(`verify --user ${u.id}`), errors[0]);
    assert.ok(fails(await verify(u.id)).some((f) => f.startsWith('unchained-row')), 'verify reports the record');
  });

  // Mutation caught: a record with no chain row read as written outside the
  // chain without checking that it was stored at all.
  it('[ACRSC] an `account.restored` record the audit storage did not keep (filtered out, no storage): no ERROR about the chain', async function () {
    const u = await account(2);
    await backup(u);
    // The record of the restore not stored, as when `audit.storage.filter`
    // does not keep it.
    const original = auditStorage.forUser;
    auditStorage.forUser = async function (id) {
      const t = await original.call(auditStorage, id);
      if (id !== u.id) return t;
      const createEvent = async (e) => {
        if (e?.content?.action !== 'account.restored') return await t.createEvent(e);
      };
      return new Proxy(t, { get: (target, prop) => prop === 'createEvent' ? createEvent : (typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop]) });
    };
    const c = capturingLogger();
    try {
      await orchestratorRestore(u, { overwrite: true }, null, c.logger);
    } finally {
      auditStorage.forUser = original;
    }
    assert.ok(await exists(u), 'restored');
    assert.deepStrictEqual((await records(u.id)).filter((e) => e.content?.action === 'account.restored'), [], 'no record stored');
    assert.deepStrictEqual(outsideChainErrors(c.errors, u.id), [], JSON.stringify(c.errors));
  });
});
