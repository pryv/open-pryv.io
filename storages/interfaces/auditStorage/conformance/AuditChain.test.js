/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Audit chain conformance: what an audit engine that offers
 * `useAuditChain` must do (see `auditChain.ts` and the engines).
 *
 * @param {Function} getStorage - async function returning an initialized storage
 * @param {Function} getUserId - function returning a unique trail id
 * @param {Function} cleanupFn - async function removing a trail (receives its id)
 * @param {Object} hooks - engine hooks:
 *   `otherStorage()`: a second storage on the same data (another pool, or
 *     another handle), chain on;
 *   `writeElsewhere(storage, userId, n, idPrefix)`: n records written from
 *     another process (or another pool), while this process writes too;
 *   `dropHead(storage, userId)`, `takeSeq(storage, userId, seq)`: damage the
 *     chain the way a restart is meant for;
 *   `breakChain(storage)`: make the chain step fail; returns `restore()`;
 *   `refusedVectors`: ids of the reference vectors the engine cannot store;
 *   `nulFreeVariants`: also store R12 / R12b without their U+0000;
 *   `scrub(storage, userId)`: run the access-integrity scrub, return the records changed;
 *   `indexUser(userId)`, `unindexUser(userId)`, `UNINDEXED_USER_ERRCODE`:
 *     optional, the users index (the guard's refusal, and the erasure under
 *     the guard).
 */
export default function auditChainConformance (getStorage, getUserId, cleanupFn, hooks = {}) {
  const assert = require('node:assert');
  const fs = require('node:fs');
  const path = require('node:path');
  const chainHelpers = require('../auditChain.ts');
  const { genesisHash, restartHash, rowHash, canonicalAuditRecord, auditChainTrouble } = chainHelpers;
  const { hasAuditChainReads } = require('../AuditStorage.ts');
  const VECTORS = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('../auditChain.ts')), '..', '..', 'test', 'fixtures', 'audit-chain-golden-vectors.json'), 'utf8'));

  let n = 0;
  const uid = (prefix) => prefix + '-' + Date.now().toString(36) + '-' + (n++);

  function auditRow (id, time) {
    return {
      id,
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds: ['access-chain-test', 'action-events.get'],
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/pryv-api',
      content: { action: 'events.get', source: { name: 'http', ip: '192.0.2.1' }, query: { limit: 20 } }
    };
  }

  /** The fixture's input encoding: `{ "$js": "undefined" }` and `{ "$js": "-0" }`. */
  function decode (v) {
    if (Array.isArray(v)) return v.map(decode);
    if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === '$js') return v.$js === '-0' ? -0 : undefined;
      return Object.fromEntries(keys.map((k) => [k, decode(v[k])]));
    }
    return v;
  }

  /**
   * Walks a whole trail: seq 1..n without gap, each link and each row hash
   * recomputed from the record as read back, the head on the last row.
   * Returns the rows.
   */
  async function checkTrail (userDb, userId, { restarts = 0 } = {}) {
    const head = await userDb.auditChainHead();
    assert.ok(head != null, 'head');
    const rows = await userDb.auditChainRows(0, 1_000_000);
    let prev = rows.length > 0 && rows[0].origin !== 'restart' ? genesisHash(userId, head.preChainCount, head.startedMs) : null;
    let seen = 0;
    rows.forEach((r, i) => {
      assert.strictEqual(r.seq, i + 1, 'seq without gap');
      assert.ok(r.event != null, 'record of seq ' + r.seq);
      assert.strictEqual(r.event.id, r.eventId);
      const expectedPrev = r.origin === 'restart' ? restartHash(userId, r.seq) : prev;
      if (r.origin === 'restart') seen++;
      assert.strictEqual(r.prevHash, expectedPrev, 'link of seq ' + r.seq);
      assert.strictEqual(rowHash(r.seq, r.origin, r.prevHash, canonicalAuditRecord(r.event)), r.rowHash, 'hash of seq ' + r.seq);
      assert.strictEqual(r.chainVersion, 1);
      prev = r.rowHash;
    });
    assert.strictEqual(seen, restarts, 'restart markers');
    assert.strictEqual(head.seq, rows.length);
    assert.strictEqual(head.rowHash, rows[rows.length - 1].rowHash);
    return rows;
  }

  /** The verifier's report of a trail, read through the engine's read surface. */
  async function verify (userDb, userId) {
    const { verifyAuditTrail } = require('../auditChainVerify.ts');
    return await verifyAuditTrail({
      sidecarTables: 'present',
      head: () => userDb.auditChainHead(),
      chainRows: (afterSeq, limit) => userDb.auditChainRows(afterSeq, limit),
      unchainedRows: (afterId, limit) => userDb.auditUnchainedRows(afterId, limit),
      rowStats: async () => ({ count: await userDb.countEvents(), minTime: null, maxTime: null }),
      checkpoints: () => userDb.auditCheckpoints()
    }, userId, {});
  }

  describe('Audit chain conformance', function () {
    this.timeout(60_000);
    let storage;
    const trails = [];
    const trail = () => { const id = getUserId(); trails.push(id); return id; };

    before(async function () {
      storage = await getStorage();
      if (typeof storage.useAuditChain !== 'function') return this.skip();
      assert.strictEqual(storage.useAuditChain(true), true);
    });

    after(async () => {
      if (storage != null && typeof storage.useAuditChain === 'function') storage.useAuditChain(false);
      for (const id of trails) if (cleanupFn) await cleanupFn(id);
    });

    it('[ACH01] a chained write returns the position, starts at the genesis of the trail and links each record to the one before', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      assert.ok(hasAuditChainReads(db), 'read surface');
      assert.strictEqual(await db.auditChainHead(), null);
      const before = Date.now();
      const p1 = await db.createEvent(auditRow(uid('acc01'), 1765000000.123));
      assert.strictEqual(p1.seq, 1);
      assert.ok(p1.startedMs >= before && p1.startedMs <= Date.now(), 'startedMs is the wall clock of the first write');
      assert.strictEqual(p1.lastCheckpointSeq, null);
      assert.strictEqual(p1.lastCheckpointMs, null);
      const p2 = await db.createEvent(auditRow(uid('acc01'), 1765000001.5));
      assert.strictEqual(p2.seq, 2);
      assert.strictEqual(p2.startedMs, p1.startedMs);
      const head = await db.auditChainHead();
      assert.deepStrictEqual({ seq: head.seq, rowHash: head.rowHash, preChainCount: head.preChainCount, startedMs: head.startedMs },
        { seq: 2, rowHash: p2.rowHash, preChainCount: 0, startedMs: p1.startedMs });
      const rows = await checkTrail(db, userId);
      assert.strictEqual(rows[0].prevHash, genesisHash(userId, 0, p1.startedMs));
      assert.strictEqual(rows[1].prevHash, p1.rowHash);
      assert.deepStrictEqual(rows.map((r) => r.origin), ['live', 'live']);
      assert.deepStrictEqual(await db.auditCheckpoints(), []);
    });

    it('[ACH02] the records written before the chain are counted in the genesis, and listed outside the chain', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      storage.useAuditChain(false);
      try {
        assert.strictEqual(await db.createEvent(auditRow(uid('acc02a'), 1765000000)), undefined);
        assert.strictEqual(await db.createEvent(auditRow(uid('acc02b'), 1765000001)), undefined);
      } finally {
        storage.useAuditChain(true);
      }
      assert.strictEqual(await db.auditChainHead(), null);
      const p = await db.createEvent(auditRow(uid('acc02c'), 1765000002));
      assert.strictEqual(p.seq, 1);
      const head = await db.auditChainHead();
      assert.strictEqual(head.preChainCount, 2);
      await checkTrail(db, userId);
      const outside = await db.auditUnchainedRows(null, 100);
      assert.strictEqual(outside.length, 2);
      assert.ok(outside.every((e) => e.id.startsWith('acc02a') || e.id.startsWith('acc02b')));
      assert.deepStrictEqual(await db.auditUnchainedRows(outside[0].id, 100), [outside[1]]);
    });

    it('[ACH03] the hash stored at write equals the hash recomputed from the record read back, over the reference vectors', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const refused = [];
      const inputs = VECTORS.rows.map((v) => ({ id: v.id, event: decode(v.input) }));
      if (hooks.nulFreeVariants) {
        for (const id of ['R12-non-ascii-nfc', 'R12b-non-ascii-nfd']) {
          const e = decode(VECTORS.rows.find((v) => v.id === id).input);
          e.content = { ...e.content, msg: e.content.msg.split('\u0000').join('') };
          inputs.push({ id: id + '-nul-free', event: e });
        }
      }
      for (const { id, event } of inputs) {
        const before = await db.auditChainHead();
        const count = await db.countEvents();
        try {
          await db.createEvent({ ...event, id: uid('acc03') });
        } catch (err) {
          refused.push(id);
          // A refused record is a failure of its own insert: nothing of the chain moved.
          assert.deepStrictEqual(await db.auditChainHead(), before, id + ': head unchanged');
          assert.strictEqual(await db.countEvents(), count, id + ': nothing stored');
        }
      }
      assert.deepStrictEqual(refused.sort(), [...(hooks.refusedVectors ?? [])].sort(), 'the vectors this engine cannot store');
      const rows = await checkTrail(db, userId);
      assert.strictEqual(rows.length, inputs.length - refused.length);
    });

    it('[ACH04] concurrent writes of one trail, in this process and through a second handle, give one chain: no gap, no fork', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const other = await hooks.otherStorage();
      try {
        const db2 = await other.forUser(userId);
        const writes = [];
        for (let i = 0; i < 25; i++) {
          writes.push(db.createEvent(auditRow(uid('acc04a'), 1765000000 + i)));
          writes.push(db2.createEvent(auditRow(uid('acc04b'), 1765000000 + i)));
        }
        const positions = await Promise.all(writes);
        assert.deepStrictEqual(positions.map((p) => p.seq).sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
        await checkTrail(db, userId);
      } finally {
        await hooks.closeOtherStorage?.(other);
      }
    });

    it('[ACH05] writes from another process (or pool) at the same time keep the chain linear', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc05'), 1765000000));
      const mine = [];
      for (let i = 0; i < 30; i++) mine.push(db.createEvent(auditRow(uid('acc05a'), 1765000001 + i)));
      await Promise.all([Promise.all(mine), hooks.writeElsewhere(storage, userId, 30, uid('acc05b'))]);
      const rows = await checkTrail(db, userId);
      assert.strictEqual(rows.length, 61);
      assert.strictEqual(await db.countEvents(), 61);
    });

    it('[ACH06] a record whose own insert fails (duplicate id) leaves the chain as it was', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const id = uid('acc06');
      await db.createEvent(auditRow(id, 1765000000));
      const head = await db.auditChainHead();
      const trouble = { ...auditChainTrouble };
      await assert.rejects(db.createEvent(auditRow(id, 1765000001)));
      assert.deepStrictEqual(await db.auditChainHead(), head);
      assert.strictEqual(await db.countEvents(), 1);
      // Not chain trouble: nothing counted, nothing written outside the chain.
      assert.deepStrictEqual({ ...auditChainTrouble }, trouble);
      assert.deepStrictEqual(await db.auditUnchainedRows(null, 10), []);
      const p = await db.createEvent(auditRow(uid('acc06'), 1765000002));
      assert.strictEqual(p.seq, 2);
      await checkTrail(db, userId);
    });

    it('[ACH16] a record the users-index guard refuses: rejected as without the chain, no chain row, no head change, nothing counted', async function () {
      if (typeof hooks.indexUser !== 'function' || typeof storage.refuseUnindexedUsers !== 'function') return this.skip();
      const { UNINDEXED_USER_ERRCODE } = hooks;
      const userId = trail();
      await hooks.indexUser(userId);
      const db = await storage.forUser(userId);
      storage.refuseUnindexedUsers(true);
      try {
        await db.createEvent(auditRow(uid('acc16'), 1765000000));
        await hooks.unindexUser(userId);
        const head = await db.auditChainHead();
        const rows = await db.auditChainRows(0, 10);
        const trouble = { ...auditChainTrouble };
        await assert.rejects(db.createEvent(auditRow(uid('acc16'), 1765000001)), (err) => err.code === UNINDEXED_USER_ERRCODE);
        assert.deepStrictEqual(await db.auditChainHead(), head);
        assert.deepStrictEqual(await db.auditChainRows(0, 10), rows);
        assert.deepStrictEqual({ ...auditChainTrouble }, trouble);
        assert.strictEqual(await db.countEvents(), 1);
      } finally {
        storage.refuseUnindexedUsers(false);
        await hooks.unindexUser(userId);
      }
    });

    it('[ACH07] the head missing while chain rows exist: a restart marker at max(seq) + 1, the head repaired, the record kept', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc07'), 1765000000));
      await db.createEvent(auditRow(uid('acc07'), 1765000001));
      await hooks.dropHead(storage, userId);
      const restarts = auditChainTrouble.restart;
      const p = await db.createEvent(auditRow(uid('acc07'), 1765000002));
      assert.strictEqual(p.seq, 3);
      assert.strictEqual(auditChainTrouble.restart, restarts + 1);
      const rows = await db.auditChainRows(0, 100);
      assert.strictEqual(rows[2].origin, 'restart');
      assert.strictEqual(rows[2].prevHash, restartHash(userId, 3));
      const head = await db.auditChainHead();
      assert.strictEqual(head.seq, 3);
      assert.strictEqual(head.preChainCount, null);
      assert.strictEqual(head.startedMs, null);
      const p4 = await db.createEvent(auditRow(uid('acc07'), 1765000003));
      assert.strictEqual(p4.seq, 4);
      assert.strictEqual((await db.auditChainRows(3, 1))[0].prevHash, p.rowHash);
    });

    it('[ACH08] the next seq already taken: a restart marker after the highest seq', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc08'), 1765000000));
      await hooks.takeSeq(storage, userId, 2);
      const p = await db.createEvent(auditRow(uid('acc08'), 1765000001));
      assert.strictEqual(p.seq, 3);
      const row = (await db.auditChainRows(2, 1))[0];
      assert.strictEqual(row.origin, 'restart');
      assert.strictEqual(row.prevHash, restartHash(userId, 3));
      assert.strictEqual((await db.auditChainHead()).seq, 3);
    });

    it('[ACH09] the chain step failing never loses the record: written once outside the chain, counted', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc09'), 1765000000));
      const head = await db.auditChainHead();
      const unchained = auditChainTrouble.unchained;
      const id = uid('acc09x');
      const restore = await hooks.breakChain(storage, userId);
      let res;
      try {
        res = await db.createEvent(auditRow(id, 1765000001));
      } finally {
        await restore();
      }
      assert.strictEqual(res, undefined);
      assert.strictEqual(auditChainTrouble.unchained, unchained + 1);
      assert.strictEqual(await db.countEvents(), 2);
      assert.deepStrictEqual((await db.auditUnchainedRows(null, 10)).map((e) => e.id), [id]);
      assert.deepStrictEqual(await db.auditChainHead(), head);
      const p = await db.createEvent(auditRow(uid('acc09'), 1765000002));
      assert.strictEqual(p.seq, 2);
      await checkTrail(db, userId);
    });

    it('[ACH10] a prune removes the chain rows of the records it removes, keeps the head', async function () {
      const userId = trail();
      const db = await storage.forUser(userId);
      if (typeof db.pruneThrough !== 'function') return this.skip();
      for (let i = 0; i < 5; i++) await db.createEvent(auditRow(uid('acc10'), 1765000000 + i));
      const head = await db.auditChainHead();
      const range = await db.pruneRange(1765000002.5, 100);
      assert.strictEqual(range.count, 3);
      assert.deepStrictEqual(await db.pruneThrough(range.last, 100), { removed: 3 });
      const rows = await db.auditChainRows(0, 100);
      assert.deepStrictEqual(rows.map((r) => r.seq), [4, 5]);
      assert.ok(rows.every((r) => r.event != null));
      assert.deepStrictEqual(await db.auditChainHead(), head);
      const p = await db.createEvent(auditRow(uid('acc10'), 1765000010));
      assert.strictEqual(p.seq, 6);
      assert.strictEqual((await db.auditChainRows(5, 1))[0].prevHash, head.rowHash);
    });

    it('[ACH11] the trails are listed; an erased trail leaves no record, chain row, head or checkpoint', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc11'), 1765000000));
      assert.ok((await storage.auditChainTrails()).includes(userId));
      await storage.deleteUser(userId);
      const again = await storage.forUser(userId);
      assert.strictEqual(await again.countEvents(), 0);
      assert.strictEqual(await again.auditChainHead(), null);
      assert.deepStrictEqual(await again.auditChainRows(0, 10), []);
      assert.deepStrictEqual(await again.auditCheckpoints(), []);
      // A trail written again after an erasure starts a new chain.
      const p = await again.createEvent(auditRow(uid('acc11'), 1765000001));
      assert.strictEqual(p.seq, 1);
      assert.strictEqual((await again.auditChainHead()).preChainCount, 0);
    });

    it('[ACH12] an erasure while the trail is written: no deadlock, nothing left, the chain of what remains is whole', async () => {
      const userId = trail();
      const indexed = typeof hooks.indexUser === 'function' && typeof storage.refuseUnindexedUsers === 'function';
      for (const guard of indexed ? [false, true] : [false]) {
        if (indexed) {
          storage.refuseUnindexedUsers(guard);
          await hooks.indexUser(userId);
        }
        try {
          const db = await storage.forUser(userId);
          const state = { stop: false };
          const errors = [];
          const loop = (async () => {
            while (!state.stop) {
              try {
                await (await storage.forUser(userId)).createEvent(auditRow(uid('acc12'), Date.now() / 1000));
              } catch (err) {
                errors.push(err);
              }
            }
          })();
          await db.createEvent(auditRow(uid('acc12'), Date.now() / 1000));
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (indexed) await hooks.unindexUser(userId);
          await storage.deleteUser(userId);
          state.stop = true;
          await loop;
          // Without the guard, writes after the erasure start a new trail; erase it again.
          await storage.deleteUser(userId);
          // Writes may fail while the trail is erased (refused by the guard, or
          // a handle closed by the erasure): never by a deadlock.
          for (const err of errors) assert.notStrictEqual(err.code, '40P01', 'deadlock: ' + err.message);
          const after = await storage.forUser(userId);
          assert.strictEqual(await after.countEvents(), 0, 'no record left (guard ' + guard + ')');
          assert.strictEqual(await after.auditChainHead(), null, 'no head left (guard ' + guard + ')');
          assert.deepStrictEqual(await after.auditChainRows(0, 10), []);
        } finally {
          if (indexed) {
            storage.refuseUnindexedUsers(false);
            await hooks.unindexUser(userId);
          }
        }
      }
    });

    it('[ACH13] the access-integrity scrub never edits a record in the chain', async function () {
      if (typeof hooks.scrub !== 'function') return this.skip();
      const userId = trail();
      const db = await storage.forUser(userId);
      const withHash = (id) => ({ ...auditRow(id, 1765000000), content: { action: 'accesses.update', record: { key: 'ACCESS:x:1', integrity: 'ACCESS:0:sha256-x' } } });
      const unchainedId = uid('acc13u');
      storage.useAuditChain(false);
      try {
        await db.createEvent(withHash(unchainedId));
      } finally {
        storage.useAuditChain(true);
      }
      const chainedId = uid('acc13c');
      await db.createEvent(withHash(chainedId));
      assert.ok(await hooks.scrub(storage, userId) >= 1);
      const all = await db.auditUnchainedRows(null, 10);
      assert.strictEqual(all.find((e) => e.id === unchainedId).content.record.integrity, undefined, 'the record outside the chain is scrubbed');
      const chained = (await db.auditChainRows(0, 10)).find((r) => r.eventId === chainedId);
      assert.strictEqual(chained.event.content.record.integrity, 'ACCESS:0:sha256-x', 'the record in the chain is left as it is');
      await checkTrail(db, userId);
    });

    it('[ACH14] an empty stream id list reads back without stream ids', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const id = uid('acc14');
      await db.createEvent({ ...auditRow(id, 1765000000), streamIds: [] });
      const back = (await db.auditChainRows(0, 1))[0].event;
      assert.strictEqual(back.streamIds, undefined);
      storage.useAuditChain(false);
      try {
        const id2 = uid('acc14');
        await db.createEvent({ ...auditRow(id2, 1765000001), streamIds: [] });
        assert.strictEqual((await db.auditUnchainedRows(null, 10)).find((e) => e.id === id2).streamIds, undefined);
      } finally {
        storage.useAuditChain(true);
      }
    });

    it('[ACH15] with the chain off, records are written as before and nothing of the chain moves', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc15'), 1765000000));
      const head = await db.auditChainHead();
      storage.useAuditChain(false);
      try {
        assert.strictEqual(await db.createEvent(auditRow(uid('acc15'), 1765000001)), undefined);
      } finally {
        storage.useAuditChain(true);
      }
      assert.deepStrictEqual(await db.auditChainHead(), head);
      assert.strictEqual(await db.countEvents(), 2);
    });

    it('[ACH17] a checkpoint is stored once per seq and reason (an unsigned one replaced by a signed one, any other kept and returned), moves the head\'s last checkpoint forward only when stored, and one not matching the chain is refused', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const positions = [];
      for (let i = 0; i < 4; i++) positions.push(await db.createEvent(auditRow(uid('acc17'), 1765000000 + i)));
      const cp = (p, reason, timeMs, extra = {}) => ({ seq: p.seq, rowHash: p.rowHash, timeMs, reason, keyId: null, signature: null, ...extra });
      const KEY_A = 'sha256:' + 'ab'.repeat(32);
      const signedA = cp(positions[2], 'periodic', 1765000100000, { keyId: KEY_A, signature: 'c2ln' });
      assert.deepStrictEqual(await db.writeCheckpoint(signedA), { stored: true, existing: null });
      assert.deepStrictEqual(await db.writeCheckpoint(cp(positions[2], 'periodic', 1765000999000)), { stored: false, existing: signedA }, 'the first one is kept, and returned');
      assert.deepStrictEqual(await db.writeCheckpoint(cp(positions[2], 'manual', 1765000200000)), { stored: true, existing: null }, 'another reason at the same seq');
      let head = await db.auditChainHead();
      assert.deepStrictEqual([head.lastCheckpointSeq, head.lastCheckpointMs], [3, 1765000100000]);
      // An older seq does not move the head back.
      assert.deepStrictEqual(await db.writeCheckpoint(cp(positions[0], 'prune', 1765000300000)), { stored: true, existing: null });
      head = await db.auditChainHead();
      assert.deepStrictEqual([head.lastCheckpointSeq, head.lastCheckpointMs], [3, 1765000100000]);
      const next = await db.createEvent(auditRow(uid('acc17'), 1765000010));
      assert.deepStrictEqual([next.seq, next.lastCheckpointSeq, next.lastCheckpointMs], [5, 3, 1765000100000], 'the next position carries the last checkpoint');
      // An unsigned row at (seq, reason) is replaced by a signed one; a row signed by another key is kept, the head not moved by it.
      const planted = cp(positions[3], 'periodic', 1765000400000);
      assert.deepStrictEqual(await db.writeCheckpoint(planted), { stored: true, existing: null });
      const signed4 = cp(positions[3], 'periodic', 1765000500000, { keyId: KEY_A, signature: 'c2lnNA==' });
      assert.deepStrictEqual(await db.writeCheckpoint(signed4), { stored: true, existing: planted }, 'the unsigned one replaced');
      head = await db.auditChainHead();
      assert.deepStrictEqual([head.lastCheckpointSeq, head.lastCheckpointMs], [4, 1765000400000], 'moved once, by the first row stored at seq 4');
      const other = cp(next, 'periodic', 1765000600000, { keyId: 'sha256:' + 'cd'.repeat(32), signature: 'b3RoZXI=' });
      assert.deepStrictEqual(await db.writeCheckpoint(other), { stored: true, existing: null });
      assert.deepStrictEqual(await db.writeCheckpoint(cp(next, 'periodic', 1765000700000, { keyId: KEY_A, signature: 'bWluZQ==' })), { stored: false, existing: other },
        'a row signed by another key is kept and returned');
      head = await db.auditChainHead();
      assert.deepStrictEqual([head.lastCheckpointSeq, head.lastCheckpointMs], [5, 1765000600000]);
      await assert.rejects(() => db.writeCheckpoint(cp({ seq: 2, rowHash: positions[0].rowHash }, 'manual', 1)), /does not match/);
      await assert.rejects(() => db.writeCheckpoint(cp({ seq: 99, rowHash: positions[0].rowHash }, 'manual', 1)), /does not match/);
      const stored = await db.auditCheckpoints();
      assert.deepStrictEqual(stored.map((c) => [c.seq, c.reason, c.timeMs, c.keyId, c.signature]), [
        [1, 'prune', 1765000300000, null, null],
        [3, 'manual', 1765000200000, null, null],
        [3, 'periodic', 1765000100000, KEY_A, 'c2ln'],
        [4, 'periodic', 1765000500000, KEY_A, 'c2lnNA=='],
        [5, 'periodic', 1765000600000, 'sha256:' + 'cd'.repeat(32), 'b3RoZXI=']
      ]);
      assert.strictEqual(stored[1].rowHash, positions[2].rowHash);
      await checkTrail(db, userId);
    });

    it('[ACH18] a prune with a seq ceiling keeps every record chained above it, whatever its time; the records outside the chain and those chained at most at it go', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      // Times out of seq order: seq 2 is newer than seq 3.
      const ids = [uid('acc18'), uid('acc18'), uid('acc18'), uid('acc18')];
      const times = [1765000010, 1765000030, 1765000020, 1765000040];
      const unchainedId = uid('acc18u');
      storage.useAuditChain(false);
      try {
        await db.createEvent(auditRow(unchainedId, 1765000001));
      } finally {
        storage.useAuditChain(true);
      }
      for (let i = 0; i < 4; i++) await db.createEvent(auditRow(ids[i], times[i]));
      // The three oldest records: outside the chain, seq 1, seq 3; seq 2 is not old enough: a cut at seq 1.
      const boundary = { time: times[2], id: ids[2] };
      // With the ceiling, what may go: the record outside the chain and seq 1; seq 3 waits.
      assert.strictEqual((await db.pruneRange(times[2] + 1, 10)).count, 3);
      assert.deepStrictEqual(await db.pruneRange(times[2] + 1, 10, 1), { count: 2, first: { time: 1765000001, id: unchainedId }, last: { time: times[0], id: ids[0] }, unchained: 1 });
      assert.strictEqual((await db.pruneThrough(boundary, 3, 1)).removed, 2);
      const left = await db.auditChainRows(null, 10);
      assert.deepStrictEqual(left.map((r) => r.seq), [2, 3, 4], 'nothing chained is kept at or below the cut');
      // A ceiling below a record keeps it whatever its time.
      const boundary2 = { time: times[3], id: ids[3] };
      assert.strictEqual((await db.pruneThrough(boundary, 1)).removed, 1, 'seq 3 removed with no ceiling');
      assert.strictEqual((await db.pruneThrough(boundary2, 10, 2)).removed, 1, 'seq 2 only');
      assert.deepStrictEqual((await db.auditChainRows(null, 10)).map((r) => r.seq), [4]);
    });

    it('[ACH32] pruneRange() with a ceiling counts the selected records that are outside the chain (unchained), capped or not, as a listing of the same selection does', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      // Outside the chain and chained, mixed in time; the chained ones not in time order (seq 2 is the newest).
      const unchainedAt = [1765000100, 1765000103, 1765000104, 1765000108];
      const chainedAt = [1765000101, 1765000109, 1765000102, 1765000105, 1765000106, 1765000107];
      storage.useAuditChain(false);
      try {
        for (const t of unchainedAt) await db.createEvent(auditRow(uid('acc32u'), t));
      } finally {
        storage.useAuditChain(true);
      }
      for (const t of chainedAt) assert.ok((await db.createEvent(auditRow(uid('acc32c'), t)))?.seq != null, 'chained');
      // The selection listed: the records older than `before`, oldest first, outside the chain or chained at most `ceiling`, at most `max`.
      const all = (await db.getEvents({ query: [] })).sort((a, b) => a.time - b.time);
      const seqOf = new Map((await db.auditChainRowsOf(all.map((e) => e.id))).map((r) => [r.eventId, r.seq]));
      const listed = (before, max, ceiling) => {
        const sel = all.filter((e) => e.time < before && (!seqOf.has(e.id) || seqOf.get(e.id) <= ceiling)).slice(0, max);
        return { count: sel.length, unchained: sel.filter((e) => !seqOf.has(e.id)).length };
      };
      for (const [before, max, ceiling] of [[1765000200, 100, 6], [1765000200, 100, 1], [1765000200, 100, 0], [1765000200, 3, 6], [1765000200, 5, 6],
        [1765000200, 6, 3], [1765000105, 100, 6], [1765000104, 2, 4], [1765000100, 100, 6]]) {
        const range = await db.pruneRange(before, max, ceiling);
        assert.deepStrictEqual({ count: range.count, unchained: range.unchained }, listed(before, max, ceiling), JSON.stringify({ before, max, ceiling }));
      }
      assert.strictEqual((await db.pruneRange(1765000200, 100)).unchained, undefined, 'not counted without a ceiling');
    });

    it('[ACH33] pruneRange() with a ceiling and `through` selects nothing after that record: records outside the chain beyond it wait, the chained ones above the ceiling inside it stay out', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      // Chained 1..6 at these times (seq 2 the newest, so a ceiling of 1 holds 3 to 6 back); outside the chain on both sides of the window's end.
      const chainedAt = [1765000101, 1765000109, 1765000102, 1765000105, 1765000106, 1765000107];
      const unchainedAt = [1765000100, 1765000103, 1765000104, 1765000108, 1765000110];
      for (const t of chainedAt) assert.ok((await db.createEvent(auditRow(uid('acc33c'), t)))?.seq != null, 'chained');
      storage.useAuditChain(false);
      try {
        for (const t of unchainedAt) await db.createEvent(auditRow(uid('acc33u'), t));
      } finally {
        storage.useAuditChain(true);
      }
      const all = (await db.getEvents({ query: [] })).sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1));
      const seqOf = new Map((await db.auditChainRowsOf(all.map((e) => e.id))).map((r) => [r.eventId, r.seq]));
      const listed = (before, max, ceiling, through) => {
        const sel = all.filter((e) => e.time < before && (e.time < through.time || (e.time === through.time && e.id <= through.id)) &&
          (!seqOf.has(e.id) || seqOf.get(e.id) <= ceiling)).slice(0, max);
        return { count: sel.length, unchained: sel.filter((e) => !seqOf.has(e.id)).length, first: sel[0]?.id ?? null, last: sel[sel.length - 1]?.id ?? null };
      };
      for (const [before, max, ceiling, windowSize] of [[1765000200, 6, 1, 6], [1765000200, 100, 1, 6], [1765000200, 4, 0, 4], [1765000200, 100, 6, 7],
        [1765000200, 100, 3, 1], [1765000106, 100, 2, 5]]) {
        // The window: the oldest `windowSize` records older than `before` (what the plan read first), its last record the bound.
        const window = await db.pruneRange(before, windowSize);
        const through = window.last;
        const range = await db.pruneRange(before, max, ceiling, through);
        const want = listed(before, max, ceiling, through);
        assert.deepStrictEqual({ count: range.count, unchained: range.unchained, first: range.first?.id ?? null, last: range.last?.id ?? null }, want,
          JSON.stringify({ before, max, ceiling, windowSize }));
      }
      // Without the bound the same ceiling lets records beyond the window in (what the bound is for).
      const window = await db.pruneRange(1765000200, 6);
      assert.ok((await db.pruneRange(1765000200, 6, 1)).count > (await db.pruneRange(1765000200, 6, 1, window.last)).count);
    });

    it('[ACH31] after a removal the access and action listings hold exactly the ids of the records left: an id whose every record went drops out; one with records left, or left only above the ceiling, stays', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const write = async (time, streamIds) => {
        const id = uid('acc31');
        await db.createEvent({ ...auditRow(id, time), streamIds });
        return id;
      };
      await write(1765000100, ['access-gone', 'action-gone.a']); // seq 1: removed, both ids dead
      await write(1765000101, ['access-live', 'action-above.b']); // seq 2: removed
      await write(1765000102, ['access-gone-2', 'action-kept.k']); // seq 3: removed, a dead id beside a kept one
      await write(1765000500, ['access-live', 'action-kept.k']); // seq 4: not old enough, stops the cut
      const above = await write(1765000103, ['access-above', 'action-above.b']); // seq 5: old enough, chained above the cut
      const range = await db.pruneRange(1765000400, 100);
      assert.deepStrictEqual([range.count, range.last.id], [4, above]);
      // The cut is seq 3 (seq 4 is not old enough).
      assert.strictEqual((await db.pruneThrough(range.last, 100, 3)).removed, 3);
      const left = await db.getEvents({ query: [] });
      const listed = new Set(left.flatMap((e) => e.streamIds));
      const expected = (prefix) => [...listed].filter((s) => s.startsWith(prefix)).sort();
      const accesses = (await db.getAllAccesses()).map((r) => r.term).sort();
      const actions = (await db.getAllActions()).map((r) => r.term).sort();
      assert.deepStrictEqual(accesses, ['access-above', 'access-live']);
      assert.deepStrictEqual(actions, ['action-above.b', 'action-kept.k']);
      assert.deepStrictEqual([accesses, actions], [expected('access-'), expected('action-')], 'as a listing made from the records left');
      // The last records removed: nothing is listed any more.
      assert.strictEqual((await db.pruneThrough({ time: 1765000501, id: '' }, 100)).removed, 2);
      assert.deepStrictEqual([await db.getAllAccesses(), await db.getAllActions()], [[], []]);
    });

    it('[ACH34] pruneChainedThrough() removes the chained records at most at a seq and older than a time, lowest seq first, with their chain rows: a younger record, a row above the seq, a chain row without its record, a record outside the chain, the head and the checkpoints stay', async function () {
      const userId = trail();
      const db = await storage.forUser(userId);
      if (typeof db.pruneChainedThrough !== 'function') return this.skip();
      // Times out of seq order: seq 3 is younger than the cut's time; seq 5's record goes by hand (its chain row stays).
      const times = [1765000010, 1765000005, 1765000500.25, 1765000020, 1765000030, 1765000040, 1765000001];
      const ids = times.map(() => uid('acc34'));
      const unchainedId = uid('acc34u');
      storage.useAuditChain(false);
      try {
        await db.createEvent(auditRow(unchainedId, 1765000000));
      } finally {
        storage.useAuditChain(true);
      }
      const positions = [];
      for (let i = 0; i < times.length; i++) positions.push(await db.createEvent(auditRow(ids[i], times[i])));
      assert.deepStrictEqual(positions.map((p) => p.seq), [1, 2, 3, 4, 5, 6, 7]);
      const cp = { seq: 2, rowHash: positions[1].rowHash, timeMs: 1765000100000, reason: 'manual', keyId: null, signature: null };
      await db.writeCheckpoint(cp);
      if (typeof hooks.deleteRecordOnly === 'function') await hooks.deleteRecordOnly(storage, userId, ids[4]);
      // The cuts the calls below remove up to (a removal goes only while the prune checkpoint of its cut is stored).
      const cuts = [6, 7].map((seq) => ({ seq, rowHash: positions[seq - 1].rowHash, timeMs: 1765000100000, reason: 'prune', keyId: null, signature: null }));
      for (const c of cuts) await db.writeCheckpoint(c);
      const head = await db.auditChainHead();
      const before = 1765000100;
      // The limit, lowest seq first: seq 1 only.
      assert.deepStrictEqual(await db.pruneChainedThrough(6, before, 1), { removed: 1 });
      assert.deepStrictEqual((await db.auditChainRows(null, 100)).map((r) => r.seq), [2, 3, 4, 5, 6, 7]);
      // Up to seq 6: seq 2, 4, 6 go (and 5 when its record is still there); seq 3 is younger (the second lock), seq 7 above the seq.
      const gone5 = typeof hooks.deleteRecordOnly === 'function';
      assert.deepStrictEqual(await db.pruneChainedThrough(6, before, 100), { removed: gone5 ? 3 : 4 });
      const left = await db.auditChainRows(null, 100);
      assert.deepStrictEqual(left.map((r) => [r.seq, r.event == null]), gone5 ? [[3, false], [5, true], [7, false]] : [[3, false], [7, false]],
        'the younger record, the chain row without its record and the row above the seq stay');
      assert.deepStrictEqual((await db.getEvents({ query: [] })).map((e) => e.id).sort(), [ids[2], ids[6], unchainedId].sort(), 'the record outside the chain stays');
      assert.deepStrictEqual(await db.auditChainHead(), head, 'the head is not touched');
      assert.deepStrictEqual(await db.auditCheckpoints(), [cp, ...cuts], 'the checkpoints are not touched');
      // Nothing left to take at that seq and time.
      assert.deepStrictEqual(await db.pruneChainedThrough(6, before, 100), { removed: 0 });
      // The time read by the walk is the stored time, unchanged.
      assert.strictEqual(left[0].event.time, times[2]);
      // The seq is included: seq 7 goes at seq 7.
      assert.deepStrictEqual(await db.pruneChainedThrough(7, before, 100), { removed: 1 });
      // A record not older than the time stays whatever the seq.
      assert.deepStrictEqual(await db.pruneChainedThrough(7, times[2], 100), { removed: 0 });
      assert.deepStrictEqual(await db.pruneChainedThrough(7, times[2] + 1, 100), { removed: 1 });
      const p = await db.createEvent(auditRow(uid('acc34'), 1765000600));
      assert.strictEqual(p.seq, 8, 'the chain goes on from its head');
    });

    it('[ACH35] after pruneChainedThrough() the access and action listings hold exactly the ids of the records left', async function () {
      const userId = trail();
      const db = await storage.forUser(userId);
      if (typeof db.pruneChainedThrough !== 'function') return this.skip();
      const positions = [];
      const write = async (time, streamIds) => {
        const id = uid('acc35');
        positions.push(await db.createEvent({ ...auditRow(id, time), streamIds }));
        return id;
      };
      await write(1765000100, ['access-gone', 'action-gone.a']); // seq 1: removed, both ids dead
      await write(1765000101, ['access-live', 'action-above.b']); // seq 2: removed
      await write(1765000102, ['access-gone-2', 'action-kept.k']); // seq 3: removed, a dead id beside a kept one
      await write(1765000500, ['access-live', 'action-kept.k']); // seq 4: not old enough, stays
      await write(1765000103, ['access-above', 'action-above.b']); // seq 5: old enough, above the seq
      for (const seq of [4, 5]) await db.writeCheckpoint({ seq, rowHash: positions[seq - 1].rowHash, timeMs: 1765000100000, reason: 'prune', keyId: null, signature: null });
      assert.deepStrictEqual(await db.pruneChainedThrough(4, 1765000400, 100), { removed: 3 });
      const left = await db.getEvents({ query: [] });
      const listed = new Set(left.flatMap((e) => e.streamIds));
      const expected = (prefix) => [...listed].filter((s) => s.startsWith(prefix)).sort();
      const accesses = (await db.getAllAccesses()).map((r) => r.term).sort();
      const actions = (await db.getAllActions()).map((r) => r.term).sort();
      assert.deepStrictEqual(accesses, ['access-above', 'access-live']);
      assert.deepStrictEqual(actions, ['action-above.b', 'action-kept.k']);
      assert.deepStrictEqual([accesses, actions], [expected('access-'), expected('action-')], 'as a listing made from the records left');
      assert.deepStrictEqual(await db.pruneChainedThrough(5, 1765000501, 100), { removed: 2 });
      assert.deepStrictEqual([await db.getAllAccesses(), await db.getAllActions()], [[], []]);
    });

    it('[ACH36] pruneChainedThrough() removes only while a checkpoint of reason `prune` is stored at exactly that seq: a trail replaced meanwhile (an overwrite restore) loses nothing', async function () {
      const db = await storage.forUser(trail());
      if (typeof db.pruneChainedThrough !== 'function') return this.skip();
      const positions = [];
      for (let i = 0; i < 4; i++) positions.push(await db.createEvent(auditRow(uid('acc36'), 1765000000 + i)));
      const cp = (seq, reason) => ({ seq, rowHash: positions[seq - 1].rowHash, timeMs: 1765000100000, reason, keyId: null, signature: null });
      assert.deepStrictEqual(await db.pruneChainedThrough(3, 1765000100, 100), { removed: 0 }, 'no checkpoint');
      await db.writeCheckpoint(cp(3, 'manual'));
      assert.deepStrictEqual(await db.pruneChainedThrough(3, 1765000100, 100), { removed: 0 }, 'a checkpoint of another reason');
      await db.writeCheckpoint(cp(2, 'prune'));
      assert.deepStrictEqual(await db.pruneChainedThrough(3, 1765000100, 100), { removed: 0 }, 'a prune checkpoint at another seq');
      await db.writeCheckpoint(cp(3, 'prune'));
      assert.deepStrictEqual(await db.pruneChainedThrough(3, 1765000100, 100), { removed: 3 }, 'the prune checkpoint of the cut');
      assert.strictEqual((await db.getEvents({ query: [] })).length, 1);
    });

    it('[ACH19] the chain rows of given records, in seq order; a record outside the chain is absent', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const ids = [uid('acc19'), uid('acc19'), uid('acc19')];
      for (let i = 0; i < 3; i++) await db.createEvent(auditRow(ids[i], 1765000000 + i));
      const outside = uid('acc19u');
      storage.useAuditChain(false);
      try {
        await db.createEvent(auditRow(outside, 1765000010));
      } finally {
        storage.useAuditChain(true);
      }
      const rows = await db.auditChainRowsOf([ids[2], outside, ids[0]]);
      assert.deepStrictEqual(rows.map((r) => [r.seq, r.eventId, r.event?.id]), [[1, ids[0], ids[0]], [3, ids[2], ids[2]]]);
      assert.deepStrictEqual(await db.auditChainRowsOf([]), []);
    });

    // -- The import of a restore: rows linked with origin `restore` --

    /** Raw rows of `count` records, as a backup exports them (written in a trail of their own, then exported). */
    async function exportedRows (prefix, count, extra = () => ({})) {
      const sourceId = trail();
      const source = await storage.forUser(sourceId);
      const ids = [];
      for (let i = 0; i < count; i++) {
        const event = { ...auditRow(uid(prefix), 1765000000 + i), ...extra(i) };
        ids.push(event.id);
        await source.createEvent(event);
      }
      const rows = await source.exportAllEvents();
      // In the order written (an export has no order).
      return ids.map((id) => rows.find((r) => r.eventid === id));
    }

    async function withBatchSize (size, body) {
      const previous = chainHelpers.auditChainImport.batchSize;
      chainHelpers.auditChainImport.batchSize = size;
      try {
        return await body();
      } finally {
        chainHelpers.auditChainImport.batchSize = previous;
      }
    }

    it('[ACH20] an import onto a trail without a chain starts it: every row linked with origin `restore`, in the order given, from the genesis of the trail', async () => {
      const rows = await exportedRows('acc20', 5);
      const userId = trail();
      const db = await storage.forUser(userId);
      const before = Date.now();
      const result = await withBatchSize(2, () => db.importAllEvents(rows));
      assert.deepStrictEqual(result, { imported: 5, linked: 5, chained: true, firstSeq: 1, lastSeq: 5 });
      const head = await db.auditChainHead();
      assert.strictEqual(head.preChainCount, 0);
      assert.ok(head.startedMs >= before && head.startedMs <= Date.now());
      const chain = await checkTrail(db, userId);
      assert.deepStrictEqual(chain.map((r) => r.origin), ['restore', 'restore', 'restore', 'restore', 'restore']);
      assert.deepStrictEqual(chain.map((r) => r.eventId), rows.map((r) => r.eventid));
      assert.deepStrictEqual(await db.auditUnchainedRows(null, 10), []);
    });

    it('[ACH21] an import onto a kept trail continues its chain: a row already stored is skipped and left as it is, the others linked after the head', async () => {
      const userId = trail();
      const db = await storage.forUser(userId);
      const keptId = uid('acc21k');
      const p1 = await db.createEvent(auditRow(keptId, 1765000000));
      await db.createEvent(auditRow(uid('acc21'), 1765000001));
      const kept = (await db.auditChainRows(0, 10))[0];
      const rows = await exportedRows('acc21i', 3);
      // The backup holds the kept record too, with other content.
      const [sameId] = await exportedRows('acc21s', 1, () => ({ id: keptId, description: 'from the backup' }));
      const result = await db.importAllEvents([rows[0], sameId, rows[1], rows[2]]);
      assert.deepStrictEqual(result, { imported: 3, linked: 3, chained: true, firstSeq: 3, lastSeq: 5 });
      const chain = await checkTrail(db, userId);
      assert.deepStrictEqual(chain.map((r) => r.origin), ['live', 'live', 'restore', 'restore', 'restore']);
      assert.deepStrictEqual(chain.slice(2).map((r) => r.eventId), rows.map((r) => r.eventid));
      assert.deepStrictEqual(chain[0], kept, 'the stored record and its chain row untouched');
      assert.strictEqual(chain[0].event.description, undefined);
      assert.strictEqual((await db.auditChainHead()).startedMs, p1.startedMs, 'the same chain');
      // Nothing new: nothing linked, the head unchanged.
      const head = await db.auditChainHead();
      assert.deepStrictEqual(await db.importAllEvents(rows), { imported: 0, linked: 0, chained: true, firstSeq: null, lastSeq: null });
      assert.deepStrictEqual(await db.auditChainHead(), head);
    });

    it('[ACH30] the verifier locates the imported rows: import, live write, import gives two ranges of restore seqs with their end records', async () => {
      const first = await exportedRows('acc30a', 3);
      const second = await exportedRows('acc30b', 2);
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.importAllEvents(first);
      const liveId = uid('acc30l');
      await db.createEvent(auditRow(liveId, 1765000500));
      await db.importAllEvents(second);
      const verdict = await verify(db, userId);
      assert.deepStrictEqual([verdict.status, verdict.findings.filter((f) => f.level === 'FAIL')], ['pass', []]);
      assert.strictEqual(verdict.restoreRows, 5);
      const ends = (r) => [r.fromSeq, r.toSeq, r.count, r.first.id, r.last.id];
      assert.deepStrictEqual(verdict.restoreRanges.map(ends), [
        [1, 3, 3, first[0].eventid, first[2].eventid],
        [5, 6, 2, second[0].eventid, second[1].eventid]
      ]);
      assert.deepStrictEqual([verdict.restoreRanges[0].first.time, verdict.restoreRanges[1].last.time], [1765000000, 1765000001]);
      assert.strictEqual(verdict.restoreRangesTruncated, false);
    });

    it('[ACH22] records written live during an import (this handle and a second one) stay chained: one chain, batches and live records interleaved', async () => {
      const rows = await exportedRows('acc22i', 12);
      const userId = trail();
      const db = await storage.forUser(userId);
      const other = await hooks.otherStorage();
      try {
        const db2 = await other.forUser(userId);
        await db.createEvent(auditRow(uid('acc22a'), 1765000100));
        const result = await withBatchSize(3, async () => {
          const importing = db.importAllEvents(rows);
          const live = [];
          for (let i = 0; i < 6; i++) {
            live.push(db.createEvent(auditRow(uid('acc22a'), 1765000101 + i)));
            live.push(db2.createEvent(auditRow(uid('acc22b'), 1765000201 + i)));
          }
          const positions = await Promise.all(live);
          for (const p of positions) assert.ok(p?.seq != null, 'a live record chained');
          return await importing;
        });
        assert.strictEqual(result.imported, 12);
        assert.strictEqual(result.linked, 12);
        assert.ok(result.firstSeq >= 2 && result.lastSeq >= result.firstSeq + 11 && result.lastSeq <= 25, JSON.stringify(result));
        const chain = await checkTrail(db, userId);
        assert.strictEqual(chain.length, 25);
        assert.strictEqual(chain.filter((r) => r.origin === 'restore').length, 12);
        assert.deepStrictEqual(chain.filter((r) => r.origin === 'restore').map((r) => r.eventId), rows.map((r) => r.eventid), 'in the order given');
        assert.deepStrictEqual(await db.auditUnchainedRows(null, 100), [], 'no record outside the chain');
      } finally {
        await hooks.closeOtherStorage?.(other);
      }
    });

    it('[ACH23] an import whose chain step fails imports every row all the same, outside the chain (counted); one that cannot continue the chain restarts it', async () => {
      const rows = await exportedRows('acc23', 4);
      const userId = trail();
      const db = await storage.forUser(userId);
      await db.createEvent(auditRow(uid('acc23l'), 1765000000));
      const unchainedBefore = auditChainTrouble.unchained;
      const restore = await hooks.breakChain(storage, userId);
      let result;
      try {
        result = await withBatchSize(3, () => db.importAllEvents(rows.slice(0, 2)));
      } finally {
        await restore();
      }
      assert.deepStrictEqual(result, { imported: 2, linked: 0, chained: true, firstSeq: null, lastSeq: null });
      assert.strictEqual(auditChainTrouble.unchained - unchainedBefore, 1, 'counted once per batch');
      const outside = (await db.auditUnchainedRows(null, 10)).map((e) => e.id).sort();
      assert.deepStrictEqual(outside, rows.slice(0, 2).map((r) => r.eventid).sort());
      // On a trail with a chain, the rows outside it FAIL the verifier.
      const verdict = await verify(db, userId);
      assert.strictEqual(verdict.status, 'fail');
      assert.ok(verdict.findings.some((f) => f.level === 'FAIL' && f.class === 'unchained-row'), JSON.stringify(verdict.findings));
      // The head lost: the next import restarts the chain at its first row.
      await hooks.dropHead(storage, userId);
      const after = await db.importAllEvents(rows.slice(2));
      assert.deepStrictEqual(after, { imported: 2, linked: 2, chained: true, firstSeq: 2, lastSeq: 3 });
      const chain = await db.auditChainRows(0, 10);
      assert.deepStrictEqual(chain.map((r) => [r.seq, r.origin]), [[1, 'live'], [2, 'restart'], [3, 'restore']]);
      assert.strictEqual(chain[1].prevHash, restartHash(userId, 2));
      assert.strictEqual(chain[2].prevHash, chain[1].rowHash);
    });

    it('[ACH24] with the chain off, an import links nothing and says how many rows it inserted', async () => {
      const rows = await exportedRows('acc24', 2);
      const userId = trail();
      const db = await storage.forUser(userId);
      storage.useAuditChain(false);
      try {
        assert.deepStrictEqual(await db.importAllEvents([rows[0], rows[1], rows[0]]), { imported: 2, linked: 0, chained: false, firstSeq: null, lastSeq: null });
      } finally {
        storage.useAuditChain(true);
      }
      assert.strictEqual(await db.auditChainHead(), null);
    });

    it('[ACH25] the platform trail is never imported into: refused, nothing written, chain on or off', async () => {
      const { PLATFORM_TRAIL_USER_ID } = require('../AuditStorage.ts');
      const rows = await exportedRows('acc25', 1);
      const db = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const count = await db.countEvents();
      const head = await db.auditChainHead();
      await assert.rejects(() => db.importAllEvents(rows), /never imported/);
      storage.useAuditChain(false);
      try {
        await assert.rejects(() => db.importAllEvents(rows), /never imported/);
      } finally {
        storage.useAuditChain(true);
      }
      assert.strictEqual(await db.countEvents(), count);
      assert.deepStrictEqual(await db.auditChainHead(), head);
    });

    it('[ACH26] an import onto a fresh trail whose first batch fell back: those rows count as before the chain, the trail verifies', async () => {
      const rows = await exportedRows('acc26', 4);
      const userId = trail();
      const db = await storage.forUser(userId);
      // The chain's table broken for the first batch only (the trail needs the table to exist first on SQLite).
      await db.importAllEvents([]);
      const restore = await hooks.breakChain(storage, userId);
      let first;
      try {
        first = await withBatchSize(2, () => db.importAllEvents(rows.slice(0, 2)));
      } finally {
        await restore();
      }
      assert.deepStrictEqual(first, { imported: 2, linked: 0, chained: true, firstSeq: null, lastSeq: null });
      const second = await db.importAllEvents(rows.slice(2));
      assert.deepStrictEqual(second, { imported: 2, linked: 2, chained: true, firstSeq: 1, lastSeq: 2 });
      assert.strictEqual((await db.auditChainHead()).preChainCount, 2, 'the rows of the batch that fell back counted before the chain');
      const verdict = await verify(db, userId);
      assert.deepStrictEqual(verdict.findings.filter((f) => f.level === 'FAIL'), []);
      assert.strictEqual(verdict.status, 'pass');
      assert.strictEqual(verdict.rowsBeforeChain, 2);
      assert.strictEqual(verdict.restoreRows, 2);
    });

    it('[ACH27] a row whose id already has a chain row (its record gone) is inserted without a new link: the rest of its batch stays chained', async function () {
      if (typeof hooks.deleteRecordOnly !== 'function') return this.skip();
      const userId = trail();
      const db = await storage.forUser(userId);
      const goneId = uid('acc27g');
      await db.createEvent(auditRow(goneId, 1765000000));
      await db.createEvent(auditRow(uid('acc27'), 1765000001));
      const [gone] = (await db.exportAllEvents()).filter((r) => r.eventid === goneId);
      await hooks.deleteRecordOnly(storage, userId, goneId);
      const rows = await exportedRows('acc27i', 2);
      const result = await db.importAllEvents([rows[0], gone, rows[1]]);
      assert.deepStrictEqual(result, { imported: 3, linked: 2, chained: true, firstSeq: 3, lastSeq: 4 });
      const chain = await checkTrail(db, userId);
      assert.deepStrictEqual(chain.map((r) => [r.origin, r.eventId]), [['live', goneId], ['live', chain[1].eventId], ['restore', rows[0].eventid], ['restore', rows[1].eventid]],
        'the record back under its own chain row, the others after the head');
    });

    it('[ACH28] an import that fails on a row of its own carries what it imported before: the batches before it stay linked', async function () {
      if (typeof hooks.badImportRow !== 'function') return this.skip();
      const rows = await exportedRows('acc28', 3);
      const userId = trail();
      const db = await storage.forUser(userId);
      const err = await withBatchSize(2, () => db.importAllEvents([rows[0], rows[1], hooks.badImportRow(rows[2])])).then(() => null, (e) => e);
      assert.ok(err != null, 'the import fails');
      assert.deepStrictEqual(err.importResult, { imported: 2, linked: 2, chained: true, firstSeq: 1, lastSeq: 2 });
      const chain = await checkTrail(db, userId);
      assert.deepStrictEqual(chain.map((r) => r.eventId), [rows[0].eventid, rows[1].eventid]);
    });

    it('[ACH29] a batch stops once it has held the lock for `maxMs` (at least one row each): every row linked, one chain', async () => {
      const rows = await exportedRows('acc29', 4);
      const userId = trail();
      const db = await storage.forUser(userId);
      const previous = chainHelpers.auditChainImport.maxMs;
      chainHelpers.auditChainImport.maxMs = 0;
      let result;
      try {
        result = await db.importAllEvents(rows);
      } finally {
        chainHelpers.auditChainImport.maxMs = previous;
      }
      assert.deepStrictEqual(result, { imported: 4, linked: 4, chained: true, firstSeq: 1, lastSeq: 4 });
      assert.deepStrictEqual((await checkTrail(db, userId)).map((r) => r.eventId), rows.map((r) => r.eventid));
    });
  });
}
