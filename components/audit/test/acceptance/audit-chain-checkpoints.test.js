/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, audit, cuid, initTests, fakeAuditEvent */

/**
 * [ACKP] Checkpoints of the audit chain, written after the audit's own
 * writes: signed only (a key configured), due by rows or by time (the clock
 * injected), anchored to a file and/or a command that never delays a write.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AuditCheckpointer, AuditAnchor, setAuditCheckpointer, getAuditCheckpointer, auditAnchorTrouble, auditCheckpointTrouble } = require('audit/src/auditCheckpoints.ts');
const { checkpointSignatureValid, auditChainKeyId, parseAnchorLine, anchorLineOf } = require('storages/interfaces/auditStorage/auditChain.ts');

describe('[ACKP] audit chain checkpoints', function () {
  this.timeout(60_000);
  let storage, saved, tmpDir;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');

  before(async function () {
    await initTests();
    storage = audit.storage;
    if (storage == null || typeof storage.useAuditChain !== 'function') return this.skip();
    storage.useAuditChain(true);
    saved = getAuditCheckpointer();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ackp-'));
  });

  afterEach(() => { if (storage != null) setAuditCheckpointer(saved); });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  async function write (userId, n = 1) {
    for (let i = 0; i < n; i++) await audit.eventForUser(userId, fakeAuditEvent('events.get'), 'events.get');
  }

  async function dropHead (userId) {
    const db = (await storage.forUser(userId)).db;
    if (typeof db.prepare === 'function') db.prepare('DELETE FROM audit_chain_head').run();
    else await db.query('DELETE FROM audit_chain_head WHERE user_id = $1', [userId]);
  }

  it('[ACKP1] due after `everyRows` chained records, or after `everySeconds` with a record chained since; nulls read as 0', () => {
    const now = 1_765_000_000_000;
    const c = new AuditCheckpointer({ everyRows: 3, everySeconds: 60, privateKey, now: () => now });
    const due = (seq, lastCheckpointSeq, lastCheckpointMs, startedMs) => c.isDue({ seq, rowHash: '0'.repeat(64), lastCheckpointSeq, lastCheckpointMs, startedMs });
    assert.strictEqual(due(1, null, null, now), false);
    assert.strictEqual(due(3, null, null, now), true, 'rows');
    assert.strictEqual(due(5, 3, now, now), false);
    assert.strictEqual(due(6, 3, now, now), true, 'rows since the last one');
    assert.strictEqual(due(2, null, null, now - 60_000), true, 'time since the start');
    assert.strictEqual(due(4, 3, now - 59_000, now - 600_000), false, 'time since the last one, not the start');
    assert.strictEqual(due(4, 4, now - 600_000, now - 600_000), false, 'nothing chained since');
    assert.strictEqual(due(7, null, null, null), true, 'a head rebuilt after a loss: at once');
    assert.strictEqual(new AuditCheckpointer({ everyRows: 1 }).signing, false, 'no key: hash-only');
  });

  it('[ACKP2] with a key, the audit\'s writes are checkpointed every `everyRows` records, signed by it; without a key, never', async () => {
    const c = new AuditCheckpointer({ everyRows: 3, everySeconds: 3600, privateKey });
    setAuditCheckpointer(c);
    const userId = 'ackp2' + cuid();
    await write(userId, 7);
    const trail = await storage.forUser(userId);
    const cps = await trail.auditCheckpoints();
    assert.deepStrictEqual(cps.map((cp) => [cp.seq, cp.reason, cp.keyId]), [[3, 'periodic', auditChainKeyId(publicKey)], [6, 'periodic', auditChainKeyId(publicKey)]]);
    const rows = await trail.auditChainRows(null, 10);
    for (const cp of cps) {
      assert.strictEqual(cp.rowHash, rows[cp.seq - 1].rowHash);
      assert.ok(checkpointSignatureValid(userId, cp, publicKey), 'signature of seq ' + cp.seq);
      assert.ok(!checkpointSignatureValid(userId + 'x', cp, publicKey), 'bound to the trail');
    }
    assert.strictEqual((await trail.auditChainHead()).lastCheckpointSeq, 6);
    // The platform trail too.
    const before = (await (await storage.forUser('platform-trail')).auditCheckpoints()).length;
    for (let i = 0; i < 3; i++) await audit.eventForUser(undefined, fakeAuditEvent('system.createUser'), 'system.createUser');
    assert.ok((await (await storage.forUser('platform-trail')).auditCheckpoints()).length > before, 'the platform trail is checkpointed');
    // A failed checkpoint is counted, never thrown (the record is stored already).
    const failed = auditCheckpointTrouble.failed;
    assert.strictEqual(await c.afterWrite(trail, userId, { seq: 7, rowHash: 'f'.repeat(64), lastCheckpointSeq: 0, lastCheckpointMs: 0, startedMs: 0 }), null);
    assert.strictEqual(auditCheckpointTrouble.failed, failed + 1);

    setAuditCheckpointer(new AuditCheckpointer({ everyRows: 1, everySeconds: 1 }));
    const hashOnly = 'ackp2h' + cuid();
    await write(hashOnly, 3);
    assert.deepStrictEqual(await (await storage.forUser(hashOnly)).auditCheckpoints(), []);
  });

  it('[ACKP3] due by time: a checkpoint when `everySeconds` passed (clock injected), then not before the next period', async () => {
    let clock = Date.now();
    setAuditCheckpointer(new AuditCheckpointer({ everyRows: 1000, everySeconds: 60, privateKey, now: () => clock }));
    const userId = 'ackp3' + cuid();
    const trail = await storage.forUser(userId);
    await write(userId);
    assert.deepStrictEqual(await trail.auditCheckpoints(), []);
    clock += 61_000;
    await write(userId);
    await write(userId);
    clock += 30_000;
    await write(userId);
    clock += 31_000;
    await write(userId);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((cp) => [cp.seq, cp.timeMs]), [[2, clock - 61_000], [5, clock]]);
  });

  it('[ACKP4] a head rebuilt after a loss: the first chained write is checkpointed at once, the next one is not', async () => {
    const clock = Date.now();
    setAuditCheckpointer(new AuditCheckpointer({ everyRows: 1000, everySeconds: 3600, privateKey, now: () => clock }));
    const userId = 'ackp4' + cuid();
    const trail = await storage.forUser(userId);
    await write(userId, 3);
    assert.deepStrictEqual(await trail.auditCheckpoints(), []);
    await dropHead(userId);
    await write(userId);
    const head = await trail.auditChainHead();
    assert.strictEqual(head.startedMs, null, 'the start is unknown after the loss');
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((cp) => cp.seq), [4], 'the restart row is signed at once');
    await write(userId);
    assert.deepStrictEqual((await trail.auditCheckpoints()).map((cp) => cp.seq), [4], 'not the next one');
  });

  it('[ACKP5] the anchor: one JSON line per signed checkpoint to the file and to the command\'s standard input', async () => {
    const file = path.join(tmpDir, 'anchors-' + cuid() + '.jsonl');
    const piped = path.join(tmpDir, 'piped-' + cuid() + '.jsonl');
    const command = [process.execPath, '-e', 'const fs=require("fs");fs.appendFileSync(process.argv[1], fs.readFileSync(0))', piped];
    const anchor = new AuditAnchor({ file, command });
    setAuditCheckpointer(new AuditCheckpointer({ everyRows: 2, privateKey, anchor }));
    const userId = 'ackp5' + cuid();
    await write(userId, 4);
    await anchor.flush();
    const cps = await (await storage.forUser(userId)).auditCheckpoints();
    const expected = cps.map((cp) => anchorLineOf(userId, cp)).join('');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), expected);
    assert.strictEqual(fs.readFileSync(piped, 'utf8'), expected);
    const line = parseAnchorLine(expected.split('\n')[0]);
    assert.deepStrictEqual(Object.keys(JSON.parse(expected.split('\n')[0])), ['v', 'userId', 'seq', 'rowHash', 'timeMs', 'reason', 'keyId', 'signature']);
    assert.deepStrictEqual([line.userId, line.seq, line.reason], [userId, 2, 'periodic']);
    assert.ok(checkpointSignatureValid(userId, line, publicKey));
  });

  it('[ACKP6] an anchor that fails or hangs never delays nor fails a write: counted, the records and checkpoints stored', async () => {
    const file = path.join(tmpDir, 'no-such-dir', 'anchors.jsonl');
    const hang = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
    const anchor = new AuditAnchor({ file, command: hang, timeoutMs: 2000 });
    setAuditCheckpointer(new AuditCheckpointer({ everyRows: 1, privateKey, anchor }));
    const before = { ...auditAnchorTrouble };
    const userId = 'ackp6' + cuid();
    const t0 = Date.now();
    await write(userId, 3);
    const spent = Date.now() - t0;
    // Waiting for the command would take at least 2 s per checkpoint.
    assert.ok(spent < 1500, `three writes took ${spent} ms: the hanging command must not be waited for`);
    assert.strictEqual((await (await storage.forUser(userId)).auditCheckpoints()).length, 3);
    await anchor.flush();
    assert.strictEqual(auditAnchorTrouble.file - before.file, 3);
    assert.strictEqual(auditAnchorTrouble.command - before.command, 3);
  });

  it('[ACKP8] from the configuration: the key file, its key id asserted, the start-log words', () => {
    const { createAuditCheckpointer } = require('audit/src/auditCheckpoints.ts');
    const file = path.join(tmpDir, 'key-' + cuid() + '.pem');
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const reader = (values) => ({ get: (key) => values[key.split(':').join('.')] });
    const K = 'audit.chain.checkpoint.';
    assert.strictEqual(createAuditCheckpointer(reader({})).describe(), 'hash-only (no checkpoint key)');
    const c = createAuditCheckpointer(reader({ [K + 'privateKeyFile']: file, [K + 'keyId']: auditChainKeyId(publicKey), [K + 'everyRows']: 5 }));
    assert.strictEqual(c.describe(), 'checkpoints signed by ' + auditChainKeyId(publicKey));
    assert.deepStrictEqual([c.signing, c.everyRows, c.everySeconds, c.anchor], [true, 5, 3600, null]);
    assert.throws(() => createAuditCheckpointer(reader({ [K + 'privateKeyFile']: file, [K + 'keyId']: 'sha256:' + '0'.repeat(64) })), /keyId/);
    assert.ok(createAuditCheckpointer(reader({ [K + 'privateKeyFile']: file, [K + 'anchorFile']: path.join(tmpDir, 'a.jsonl') })).anchor != null);
  });

  it('[ACKP7] the anchor command runs one at a time; a full queue drops the line (counted)', async () => {
    const hang = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
    const anchor = new AuditAnchor({ command: hang, timeoutMs: 300, queueMax: 2 });
    const dropped = auditAnchorTrouble.dropped;
    for (let i = 0; i < 5; i++) anchor.push('{"line":' + i + '}\n');
    assert.strictEqual(auditAnchorTrouble.dropped - dropped, 2, 'one running, two waiting, two dropped');
    await anchor.flush();
  });

  it('[ACKP9] a checkpoint of the head now (a restore\'s): through `store`, signed with a key, unsigned without; none without a head; never a throw', async () => {
    const head = { seq: 4, rowHash: 'ab'.repeat(32) };
    const stored = [];
    const t = { auditChainHead: async () => head, writeCheckpoint: async (cp) => { stored.push(cp); return { stored: true, existing: null }; } };
    const signer = new AuditCheckpointer({ privateKey, now: () => 1765000000000 });
    const cp = await signer.checkpointHead(t, 'ackp9', 'restore');
    assert.deepStrictEqual([cp.seq, cp.rowHash, cp.reason, cp.timeMs, cp.keyId], [4, head.rowHash, 'restore', 1765000000000, auditChainKeyId(publicKey)]);
    assert.ok(checkpointSignatureValid('ackp9', cp, publicKey));
    assert.deepStrictEqual(stored, [cp]);
    const unsigned = await new AuditCheckpointer({}).checkpointHead(t, 'ackp9', 'restore');
    assert.deepStrictEqual([unsigned.keyId, unsigned.signature], [null, null], 'hash-only: unsigned');
    assert.strictEqual(await signer.checkpointHead({ auditChainHead: async () => null, writeCheckpoint: t.writeCheckpoint }, 'ackp9', 'restore'), null);
    assert.strictEqual(await signer.checkpointHead({}, 'ackp9', 'restore'), null, 'an engine that cannot tell');
    const failed = auditCheckpointTrouble.failed;
    const broken = { auditChainHead: async () => head, writeCheckpoint: async () => { throw new Error('injected'); } };
    assert.strictEqual(await signer.checkpointHead(broken, 'ackp9', 'restore'), null);
    assert.strictEqual(auditCheckpointTrouble.failed - failed, 1, 'counted');
  });
});
