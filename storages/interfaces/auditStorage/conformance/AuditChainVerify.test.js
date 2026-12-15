/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The offline verifier of the audit chain on an engine's store opened
 * read-only (`openAuditReadOnly`): trails written by the engine, then
 * tampered with the way someone with access to the store would, then
 * verified. Each test asserts the class and the position of what is found.
 *
 * @param {Function} getStorage - async function returning an initialized storage (chain on)
 * @param {Function} getUserId - function returning a unique trail id
 * @param {Function} cleanupFn - async function removing a trail (receives its id)
 * @param {Object} hooks - engine hooks:
 *   `openReadOnly(storage)`: the engine's store opened read-only, on the data of `storage`;
 *   `tamper(storage, userId)`: an object editing the store directly:
 *     `deleteRecord(eventId)`, `renameRecord(eventId, newId)`, `deleteChainRow(seq)`,
 *     `swapChainRecords(seqA, seqB)`, `dropHead()`, `rewindHead(seq, rowHash)`,
 *     `graftFrom(otherUserId)` (this trail replaced by the other's records, chain and head),
 *     `insertChainRow(seq, eventId)` (a chain row with any hashes),
 *     optional `dropChainTables()` (the chain's tables of this trail removed),
 *     optional `dropChainTable()` (`audit_chain` alone removed, the head kept).
 */
export default function auditChainVerifyConformance (getStorage, getUserId, cleanupFn, hooks = {}) {
  const assert = require('node:assert');
  const { verifyAuditStore } = require('../auditChainVerify.ts');

  let n = 0;
  const uid = (prefix) => prefix + '-' + Date.now().toString(36) + '-' + (n++);

  function auditRow (id, time) {
    return {
      id,
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-verify-test', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', source: { name: 'http', ip: '192.0.2.1' }, n: id }
    };
  }

  describe('Audit chain verifier conformance', function () {
    this.timeout(60_000);
    let storage;
    const trails = [];
    const trail = () => { const id = getUserId(); trails.push(id); return id; };

    before(async function () {
      storage = await getStorage();
      if (typeof storage.useAuditChain !== 'function' || typeof hooks.openReadOnly !== 'function') return this.skip();
      assert.strictEqual(storage.useAuditChain(true), true);
    });

    after(async () => {
      if (storage != null && typeof storage.useAuditChain === 'function') storage.useAuditChain(true);
      for (const id of trails) if (cleanupFn) await cleanupFn(id);
    });

    async function unchained (fn) {
      storage.useAuditChain(false);
      try {
        return await fn();
      } finally {
        storage.useAuditChain(true);
      }
    }

    /**
     * A trail of `pre` records written before the chain, then `chained`
     * chained records. Returns the ids, in order, and the records' base time.
     */
    async function writeTrail (userId, { pre = 0, chained = 5 } = {}) {
      const db = await storage.forUser(userId);
      const t0 = Math.floor(Date.now() / 1000) - 3600;
      const preIds = [];
      for (let i = 0; i < pre; i++) {
        const id = uid('pre');
        await unchained(() => db.createEvent(auditRow(id, t0 - 100 + i)));
        preIds.push(id);
      }
      const ids = [];
      for (let i = 0; i < chained; i++) {
        const id = uid('ch');
        const p = await db.createEvent(auditRow(id, t0 + i));
        assert.strictEqual(p.seq, i + 1);
        ids.push(id);
      }
      return { db, ids, preIds, t0 };
    }

    async function verify (userId, options = {}) {
      const store = await hooks.openReadOnly(storage);
      try {
        const report = await verifyAuditStore(store, { userIds: [userId], ...options });
        assert.strictEqual(report.readOnly, true);
        return report.trails[0];
      } finally {
        await store.close();
      }
    }

    const fails = (t) => t.findings.filter((f) => f.level === 'FAIL').map((f) => f.class + (f.seq != null ? '@' + f.seq : '')).sort();
    const warns = (t) => t.findings.filter((f) => f.level === 'WARN').map((f) => f.class + (f.seq != null ? '@' + f.seq : '')).sort();

    it('[ACV01] an untouched trail passes, with the records before the chain counted, and is listed by the read-only store', async () => {
      const userId = trail();
      await writeTrail(userId, { pre: 2, chained: 5 });
      const store = await hooks.openReadOnly(storage);
      try {
        assert.ok((await store.trails()).includes(userId), 'the trail is listed');
      } finally {
        await store.close();
      }
      const t = await verify(userId);
      assert.strictEqual(t.status, 'pass', JSON.stringify(t.findings));
      assert.deepStrictEqual(t.findings, []);
      assert.strictEqual(t.chainRows, 5);
      assert.strictEqual(t.rows, 7);
      assert.strictEqual(t.headSeq, 5);
      assert.strictEqual(t.rowsBeforeChain, 2);
      assert.strictEqual(t.chainStart.known, true);
      assert.strictEqual(t.chainStart.preChainCount, 2);
    });

    it('[ACV02] the content of a record edited: row-mismatch at its seq, nothing else', async () => {
      const userId = trail();
      const { db, ids } = await writeTrail(userId);
      const stored = (await db.auditChainRows(2, 1))[0].event;
      await db.updateEvent(ids[2], { ...stored, content: { action: 'events.get', n: 'edited' } });
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['row-mismatch@3']);
      assert.deepStrictEqual(warns(t), []);
    });

    // Each other stored field edited (the id: see ACV05): the new values all differ from those written.
    const EDITS = {
      headId: 'some-head-id',
      streamIds: ['access-other', 'action-events.get'],
      time: 1500000000,
      endTime: 1500000001,
      deleted: 1500000002,
      type: 'audit-log/other',
      description: 'added',
      clientData: { added: true },
      integrity: 'EVENT:0:sha256-added',
      attachments: [{ id: 'att', fileName: 'x.txt', type: 'text/plain', size: 1, readToken: 'r' }],
      trashed: true,
      created: 1500000003,
      createdBy: 'someone-else',
      modified: 1500000004,
      modifiedBy: 'someone-else'
    };
    for (const [field, value] of Object.entries(EDITS)) {
      it(`[ACV03] the field ${field} of a record edited: row-mismatch at its seq` + (['headId', 'deleted', 'trashed'].includes(field) ? ', and the record reported hidden' : ''), async () => {
        const userId = trail();
        const { db, ids } = await writeTrail(userId, { chained: 3 });
        const stored = (await db.auditChainRows(1, 1))[0].event;
        await db.updateEvent(ids[1], { ...stored, [field]: value });
        const t = await verify(userId);
        assert.deepStrictEqual(fails(t), ['row-mismatch@2']);
        assert.deepStrictEqual(warns(t), ['headId', 'deleted', 'trashed'].includes(field) ? ['row-hidden@2'] : []);
      });
    }

    it('[ACV04] a record and its chain row deleted: seq-gap at its seq', async () => {
      const userId = trail();
      const { ids } = await writeTrail(userId);
      const t1 = await hooks.tamper(storage, userId);
      await t1.deleteRecord(ids[2]);
      await t1.deleteChainRow(3);
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['seq-gap@3']);
      assert.strictEqual(t.findings.find((f) => f.class === 'seq-gap').count, 1);
    });

    it('[ACV05] a record deleted (its chain row left): row-missing at its seq; a record renamed: row-missing, and the record outside the chain', async () => {
      const userId = trail();
      const { ids } = await writeTrail(userId);
      const tamper = await hooks.tamper(storage, userId);
      await tamper.deleteRecord(ids[2]);
      let t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['row-missing@3']);
      const newId = uid('renamed');
      await tamper.renameRecord(ids[3], newId);
      t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['row-missing@3', 'row-missing@4', 'unchained-row']);
      assert.deepStrictEqual(t.findings.find((f) => f.class === 'unchained-row').ids, [newId]);
    });

    it('[ACV06] two records swapped in the chain: row-mismatch at both', async () => {
      const userId = trail();
      await writeTrail(userId);
      await (await hooks.tamper(storage, userId)).swapChainRecords(2, 3);
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['row-mismatch@2', 'row-mismatch@3']);
    });

    it('[ACV07] a record inserted outside the chain, inside its span or backdated before its start: unchained-row', async () => {
      const userId = trail();
      const { db, t0 } = await writeTrail(userId, { pre: 2 });
      const inside = uid('inside');
      await unchained(() => db.createEvent(auditRow(inside, Date.now() / 1000 + 5)));
      let t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['unchained-row']);
      assert.deepStrictEqual(t.findings[0].ids, [inside]);
      assert.strictEqual(t.findings[0].why, 'after-chain-start');
      assert.strictEqual(t.rowsBeforeChain, 2);

      const other = trail();
      const w = await writeTrail(other, { pre: 2 });
      const backdated = uid('backdated');
      await unchained(() => w.db.createEvent(auditRow(backdated, t0 - 10000)));
      t = await verify(other);
      assert.deepStrictEqual(fails(t), ['unchained-row']);
      assert.strictEqual(t.findings[0].why, 'more-than-counted-before-chain');
      assert.strictEqual(t.findings[0].count, 3);
      assert.ok(t.findings[0].ids.includes(backdated));
    });

    it('[ACV08] another trail\'s chain grafted onto this one: genesis-mismatch at seq 1', async () => {
      const userId = trail();
      const donor = trail();
      await writeTrail(userId);
      await writeTrail(donor);
      assert.strictEqual((await verify(donor)).status, 'pass');
      await (await hooks.tamper(storage, userId)).graftFrom(donor);
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['genesis-mismatch@1']);
    });

    it('[ACV09] the head removed: head-mismatch, the chain\'s start unknown, every record outside the chain fails', async () => {
      const userId = trail();
      const { preIds } = await writeTrail(userId, { pre: 2 });
      await (await hooks.tamper(storage, userId)).dropHead();
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['genesis-unverifiable@1', 'head-mismatch', 'unchained-row']);
      assert.deepStrictEqual(t.findings.find((f) => f.class === 'unchained-row').ids, [...preIds].sort());
      assert.strictEqual(t.chainStart.known, false);
      assert.strictEqual(t.rowsBeforeChain, 'unknown');
    });

    it('[ACV10] the head lost, then a record written (restart): restart at its seq, genesis-unverifiable and never genesis-mismatch, the rows around still checked, every record outside the chain fails', async () => {
      const userId = trail();
      const { db, ids, preIds, t0 } = await writeTrail(userId, { pre: 2, chained: 4 });
      const tamper = await hooks.tamper(storage, userId);
      await tamper.dropHead();
      const p = await db.createEvent(auditRow(uid('after-restart'), t0 + 10));
      assert.strictEqual(p.seq, 5);
      await db.createEvent(auditRow(uid('after-restart'), t0 + 11));
      // A tamper before the restart is still found at its position.
      const stored = (await db.auditChainRows(1, 1))[0].event;
      await db.updateEvent(ids[1], { ...stored, description: 'edited' });
      // A record backdated before row 1: would pass as "before the chain" if the lost values were read as numbers.
      const backdated = uid('backdated');
      await unchained(() => db.createEvent(auditRow(backdated, t0 - 10000)));
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['genesis-unverifiable@1', 'restart@5', 'row-mismatch@2', 'unchained-row']);
      const f = t.findings.find((x) => x.class === 'unchained-row');
      assert.strictEqual(f.why, 'chain-start-unknown');
      assert.deepStrictEqual(f.ids, [...preIds, backdated].sort());
      assert.strictEqual(f.idsTruncated, undefined);
      assert.deepStrictEqual(t.chainStart, { known: false, preChainCount: null, startedMs: null });
      assert.strictEqual(t.rowsBeforeChain, 'unknown');
      assert.match(t.findings.find((x) => x.class === 'restart').message, /head of this trail was lost and rebuilt/);
    });

    it('[ACV11] a restart because the next seq was taken (head kept): restart at its seq, genesis still checked', async () => {
      const userId = trail();
      const { db } = await writeTrail(userId, { chained: 3 });
      const rows = await db.auditChainRows(0, 10);
      await (await hooks.tamper(storage, userId)).rewindHead(2, rows[1].rowHash);
      const p = await db.createEvent(auditRow(uid('restart'), Date.now() / 1000));
      assert.strictEqual(p.seq, 4);
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['restart@4']);
      assert.strictEqual(t.chainStart.known, true);
    });

    it('[ACV12] a trail written with the chain off: one no-chain WARN (tables empty), strict under --chain-since', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const t0 = Math.floor(Date.now() / 1000) - 100;
      await unchained(async () => {
        await db.createEvent(auditRow(uid('off'), t0));
        await db.createEvent(auditRow(uid('off'), t0 + 10));
      });
      let t = await verify(userId);
      assert.strictEqual(t.status, 'not-chained');
      assert.strictEqual(t.chained, false);
      assert.deepStrictEqual(t.findings.map((f) => [f.level, f.class, f.sidecarTables, f.count]), [['WARN', 'no-chain', 'empty', 2]]);
      t = await verify(userId, { chainSinceMs: (t0 + 5) * 1000 });
      assert.strictEqual(t.status, 'fail');
      assert.strictEqual(t.findings.find((f) => f.class === 'unchained-row').count, 1);
      t = await verify(userId, { chainSinceMs: (t0 + 20) * 1000 });
      assert.strictEqual(t.status, 'not-chained');
    });

    it('[ACV19] the upgrade: a trail written with the chain off (on SQLite a file without its tables, as an older image leaves it) chains from the next record, its genesis counts the records before, and verify passes, also under --chain-since the upgrade time', async () => {
      const userId = trail();
      let db = await storage.forUser(userId);
      const t0 = Math.floor(Date.now() / 1000) - 600;
      const old = [uid('old'), uid('old'), uid('old')];
      await unchained(async () => {
        for (let i = 0; i < old.length; i++) await db.createEvent(auditRow(old[i], t0 + i));
      });
      const tamper = await hooks.tamper(storage, userId);
      if (typeof tamper.dropChainTables === 'function') {
        await tamper.dropChainTables();
        const before = await verify(userId);
        assert.deepStrictEqual(before.findings.map((f) => [f.class, f.sidecarTables, f.count]), [['no-chain', 'absent', 3]]);
        db = await storage.forUser(userId);
      }
      const upgradeMs = Date.now();
      const p1 = await db.createEvent(auditRow(uid('new'), upgradeMs / 1000));
      const p2 = await db.createEvent(auditRow(uid('new'), upgradeMs / 1000 + 1));
      assert.deepStrictEqual([p1?.seq, p2?.seq], [1, 2], 'chained from the next record');
      assert.strictEqual((await db.auditChainHead()).preChainCount, 3, 'the genesis counts the records before the chain');
      for (const options of [{}, { chainSinceMs: upgradeMs }]) {
        const t = await verify(userId, options);
        assert.deepStrictEqual([t.status, fails(t), warns(t)], ['pass', [], []], JSON.stringify(options));
        assert.deepStrictEqual([t.rows, t.chainRows, t.rowsBeforeChain], [5, 2, 3]);
      }
    });

    it('[ACV14] a record hidden behind a chain row at seq 0 or below: link-broken at that seq, the trail fails', async () => {
      const userId = trail();
      const { db } = await writeTrail(userId, { chained: 3 });
      const tamper = await hooks.tamper(storage, userId);
      for (const seq of [0, -1]) {
        const id = uid('forged');
        await unchained(() => db.createEvent(auditRow(id, Date.now() / 1000)));
        await tamper.insertChainRow(seq, id);
      }
      const t = await verify(userId);
      assert.deepStrictEqual(fails(t), ['link-broken@-1', 'link-broken@0']);
    });

    it('[ACV15] the chain table removed, its head kept: head-mismatch, never no-chain', async function () {
      const userId = trail();
      await writeTrail(userId, { chained: 3 });
      const tamper = await hooks.tamper(storage, userId);
      if (typeof tamper.dropChainTable !== 'function') return this.skip();
      await tamper.dropChainTable();
      const t = await verify(userId);
      assert.strictEqual(t.chained, true);
      assert.strictEqual(t.status, 'fail');
      assert.ok(fails(t).includes('head-mismatch@3'), JSON.stringify(fails(t)));
      assert.ok(!t.findings.some((f) => f.class === 'no-chain'));
    });

    it('[ACV16] the records and the head removed, the chain rows kept: the trail is still listed, and fails', async () => {
      const userId = trail();
      const { ids } = await writeTrail(userId, { chained: 2 });
      const tamper = await hooks.tamper(storage, userId);
      for (const id of ids) await tamper.deleteRecord(id);
      await tamper.dropHead();
      const store = await hooks.openReadOnly(storage);
      try {
        assert.ok((await store.trails()).includes(userId), 'the trail is listed');
      } finally {
        await store.close();
      }
      const t = await verify(userId);
      assert.strictEqual(t.status, 'fail');
      assert.ok(fails(t).includes('row-missing@1') && fails(t).includes('row-missing@2'), JSON.stringify(fails(t)));
    });

    it('[ACV13] the chain\'s tables removed: no-chain (absent), never a pass', async function () {
      const userId = trail();
      await writeTrail(userId, { chained: 3 });
      const tamper = await hooks.tamper(storage, userId);
      if (typeof tamper.dropChainTables !== 'function') return this.skip();
      await tamper.dropChainTables();
      const t = await verify(userId);
      assert.strictEqual(t.status, 'not-chained');
      assert.deepStrictEqual(t.findings.map((f) => [f.level, f.class, f.sidecarTables, f.count]), [['WARN', 'no-chain', 'absent', 3]]);
    });

    // ---- Signed checkpoints and anchors, on the engine's own store ----

    const crypto = require('node:crypto');
    const { signCheckpoint, auditChainKeyId, anchorLineOf, parseAnchorLine, rowHash, canonicalAuditRecord } = require('../auditChain.ts');
    const KEY = crypto.generateKeyPairSync('ed25519');
    const KEYS = new Map([[auditChainKeyId(KEY.publicKey), KEY.publicKey]]);

    /** Signs and stores a checkpoint of the trail at `seq`; returns it. */
    async function signAt (db, userId, seq) {
      const row = (await db.auditChainRows(seq - 1, 1))[0];
      const cp = { seq, rowHash: row.rowHash, timeMs: Date.now(), reason: 'periodic', keyId: auditChainKeyId(KEY.publicKey), signature: null };
      cp.signature = signCheckpoint(userId, cp, KEY.privateKey);
      assert.deepStrictEqual(await db.writeCheckpoint(cp), { stored: true, existing: null });
      return cp;
    }

    it('[ACV17] signed checkpoints verify with the key; a chain recomputed without the key fails at the checkpoint; with the checkpoints removed too, only the anchor copy finds it', async function () {
      const userId = trail();
      const { db, ids } = await writeTrail(userId, { chained: 6 });
      const tamper = await hooks.tamper(storage, userId);
      if (typeof tamper.setChainRow !== 'function') return this.skip();
      const cp2 = await signAt(db, userId, 2);
      const cp5 = await signAt(db, userId, 5);
      let t = await verify(userId, { publicKeys: KEYS });
      assert.deepStrictEqual([fails(t), warns(t), t.checkpoints.signatureVerified], [[], ['tail-unsigned@6'], 2]);
      const anchors = [cp2, cp5].map((cp) => parseAnchorLine(anchorLineOf(userId, cp)));
      t = await verify(userId, { publicKeys: KEYS, anchors });
      assert.deepStrictEqual(fails(t), []);

      // Record 3 edited, the hashes from seq 3 recomputed, the head moved: what someone who can write the store, without the key, can do.
      const rows = await db.auditChainRows(null, 100);
      const stored = rows[2].event;
      await db.updateEvent(ids[2], { ...stored, description: 'rewritten' });
      let prev = rows[1].rowHash;
      for (const r of (await db.auditChainRows(2, 100))) {
        const h = rowHash(r.seq, r.origin, prev, canonicalAuditRecord(r.event));
        await tamper.setChainRow(r.seq, prev, h);
        prev = h;
      }
      await tamper.rewindHead(6, prev);
      t = await verify(userId, { publicKeys: KEYS });
      assert.deepStrictEqual(fails(t), ['checkpoint-mismatch@5'], 'the chain itself is consistent: only the signed checkpoint finds it');
      await tamper.deleteCheckpoints();
      t = await verify(userId, { publicKeys: KEYS });
      assert.deepStrictEqual([fails(t), warns(t)], [[], ['no-checkpoint']], 'the documented limit without an anchor copy');
      t = await verify(userId, { publicKeys: KEYS, anchors });
      assert.deepStrictEqual(fails(t), ['anchor-mismatch@2', 'anchor-mismatch@5']);
    });

    it('[ACV18] cut after a checkpoint and appended to again: checkpoint-mismatch at its seq; a forged signature: checkpoint-bad-signature', async function () {
      const userId = trail();
      const { db, ids } = await writeTrail(userId, { chained: 5 });
      const tamper = await hooks.tamper(storage, userId);
      if (typeof tamper.setChainRow !== 'function') return this.skip();
      await signAt(db, userId, 4);
      const rows = await db.auditChainRows(null, 100);
      for (let seq = 3; seq <= 5; seq++) {
        await tamper.deleteRecord(ids[seq - 1]);
        await tamper.deleteChainRow(seq);
      }
      await tamper.rewindHead(2, rows[1].rowHash);
      for (let i = 0; i < 3; i++) assert.strictEqual((await db.createEvent(auditRow(uid('again'), Math.floor(Date.now() / 1000) + i))).seq, 3 + i);
      let t = await verify(userId, { publicKeys: KEYS });
      assert.deepStrictEqual(fails(t), ['checkpoint-mismatch@4']);

      // A checkpoint signed by another key that claims the operator's key id.
      const other = trail();
      const w = await writeTrail(other, { chained: 3 });
      const row = (await w.db.auditChainRows(2, 1))[0];
      const forged = { seq: 3, rowHash: row.rowHash, timeMs: Date.now(), reason: 'manual', keyId: auditChainKeyId(KEY.publicKey), signature: null };
      forged.signature = signCheckpoint(other, forged, crypto.generateKeyPairSync('ed25519').privateKey);
      await w.db.writeCheckpoint(forged);
      t = await verify(other, { publicKeys: KEYS });
      assert.deepStrictEqual(fails(t), ['checkpoint-bad-signature@3']);
    });
  });
}
