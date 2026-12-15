/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * AuditStorage + UserAuditDatabase conformance test suite.
 * Tests the LRU-cached Storage manager and the per-user Database contract.
 *
 * @param {Function} getStorage - async function returning an initialized Storage instance
 * @param {Function} getUserId - function returning a unique userId for test isolation
 * @param {Function} cleanupFn - async function called after tests for cleanup (receives userId)
 * @param {Object} [engineHooks] - engine test hooks, all optional:
 *   `setSummaryChunkRows(rows)` sets the window size of a windowed `summarize`
 *   and returns the previous one;
 *   `removePlatformTrailRows(storage, eventIds)` removes the platform-trail
 *   rows the tests wrote (the storage refuses to delete the trail itself)
 */
export default function conformanceTests (getStorage, getUserId, cleanupFn, engineHooks = {}) {
  const assert = require('node:assert');
  const { validateAuditStorage } = require('../AuditStorage.ts');
  const { validateUserAuditDatabase } = require('../UserAuditDatabase.ts');

  describe('AuditStorage conformance', () => {
    let storage;
    let userId;
    let userDb;

    before(async () => {
      storage = await getStorage();
      userId = getUserId();
      userDb = await storage.forUser(userId);
    });

    after(async () => {
      if (cleanupFn) await cleanupFn(userId);
    });

    it('[SQ01] must pass validateAuditStorage', () => {
      validateAuditStorage(storage);
    });

    it('[SQ02] getVersion() must return a version string', () => {
      const version = storage.getVersion();
      assert.ok(typeof version === 'string');
      assert.ok(version.length > 0);
    });

    it('[SQ03] forUser() must return a UserDatabase instance', async () => {
      assert.ok(userDb);
      assert.strictEqual(typeof userDb.getEvents, 'function');
    });

    it('[SQ04] forUser() must return the same cached instance', async () => {
      const userDb2 = await storage.forUser(userId);
      assert.strictEqual(userDb, userDb2);
    });

    describe('UserAuditDatabase conformance', () => {
      it('[SQ05] must pass validateUserAuditDatabase', () => {
        validateUserAuditDatabase(userDb);
      });

      it('[SQ06] countEvents() must return 0 initially', async () => {
        const count = await userDb.countEvents();
        assert.strictEqual(count, 0);
      });

      const testEvent = {
        id: 'sq-test-event-1',
        streamIds: ['sq-stream-1'],
        type: 'test/test',
        time: 1000,
        created: 1000,
        createdBy: 'test',
        modified: 1000,
        modifiedBy: 'test'
      };

      it('[SQ07] createEvent() must insert an event', async () => {
        await userDb.createEvent(testEvent);
        const count = await userDb.countEvents();
        assert.strictEqual(count, 1);
      });

      it('[SQ08] getOneEvent() must return the inserted event', async () => {
        const event = await userDb.getOneEvent('sq-test-event-1');
        assert.ok(event);
        assert.strictEqual(event.id, 'sq-test-event-1');
        assert.strictEqual(event.type, 'test/test');
      });

      it('[SQ09] getEvents() must return matching events', async () => {
        const events = await userDb.getEvents({
          query: [
            { type: 'equal', content: { field: 'type', value: 'test/test' } }
          ]
        });
        assert.ok(Array.isArray(events));
        assert.ok(events.length >= 1);
      });

      it('[SQ10] updateEvent() must update the event', async () => {
        const updated = await userDb.updateEvent('sq-test-event-1', {
          type: 'test/updated',
          modified: 2000,
          modifiedBy: 'test-update'
        });
        assert.ok(updated);
        const event = await userDb.getOneEvent('sq-test-event-1');
        assert.strictEqual(event.type, 'test/updated');
      });

      it('[SQ11] getAllActions() must return an array', async () => {
        const actions = await userDb.getAllActions();
        assert.ok(Array.isArray(actions));
      });

      it('[SQ12] getAllAccesses() must return an array', async () => {
        const accesses = await userDb.getAllAccesses();
        assert.ok(Array.isArray(accesses));
      });

      it('[SQ17] createEvent()/getOneEvent() must round-trip breach-scope content fields', async () => {
        // The breach-scope read enrichment rides inside the `content` JSON blob
        // (TEXT on SQLite, JSONB on PG). Assert both engines preserve the shape,
        // including a re-prefixed non-local stream id and the incomplete flag.
        const contentEvent = {
          id: 'sq-breach-scope-1',
          streamIds: ['sq-stream-1'],
          type: 'test/test',
          time: 3000,
          created: 3000,
          createdBy: 'test',
          modified: 3000,
          modifiedBy: 'test',
          content: {
            action: 'events.get',
            recordCount: 42,
            recordCountIncomplete: true,
            scopedStreamIds: ['yo', ':_audit:access-xyz'],
            scopedStreamCount: 2
          }
        };
        await userDb.createEvent(contentEvent);
        const event = await userDb.getOneEvent('sq-breach-scope-1');
        assert.ok(event);
        assert.ok(event.content, 'content persisted');
        assert.strictEqual(event.content.recordCount, 42);
        assert.strictEqual(event.content.recordCountIncomplete, true);
        assert.deepEqual(event.content.scopedStreamIds, ['yo', ':_audit:access-xyz']);
        assert.strictEqual(event.content.scopedStreamCount, 2);
      });

      describe('migration methods', () => {
        it('[SQ13] exportAllEvents() must return all raw rows', async () => {
          const rows = await userDb.exportAllEvents();
          assert.ok(Array.isArray(rows));
          assert.ok(rows.length >= 1);
          // Raw rows use 'eventid' not 'id'
          assert.ok(rows[0].eventid != null);
        });

        it('[SQ14] importAllEvents() must insert raw rows', async () => {
          const rows = await userDb.exportAllEvents();
          // Modify eventid to avoid UNIQUE constraint
          const importRow = Object.assign({}, rows[0], { eventid: 'sq-imported-1' });
          await userDb.importAllEvents([importRow]);
          const count = await userDb.countEvents();
          assert.ok(count >= 2);
        });

        // Its own account and row: it runs alone as well as after the tests above.
        describe('importAllEvents() onto an id already stored', () => {
          let ownUserId;
          let ownDb;

          before(async () => {
            ownUserId = getUserId() + '-aarsb';
            ownDb = await storage.forUser(ownUserId);
            await ownDb.createEvent({ id: 'aarsb-stored', streamIds: ['sq-stream-1'], type: 'test/test', time: 4000, created: 4000, createdBy: 'test', modified: 4000, modifiedBy: 'test', description: 'stored' });
          });

          after(async () => {
            if (cleanupFn) await cleanupFn(ownUserId);
          });

          // Mutation caught: a plain INSERT (the SQLite engine's before), which
          // throws on the first id already there and imports none of the rest.
          it('[AARSB] importAllEvents() skips a row whose id is already stored, keeps the stored one and imports the others', async () => {
            const stored = (await ownDb.exportAllEvents()).find((r) => r.eventid === 'aarsb-stored');
            assert.ok(stored != null, 'the row set up for this test');
            const countBefore = await ownDb.countEvents();
            const fresh = Object.assign({}, stored, { eventid: 'aarsb-new' });
            const sameId = Object.assign({}, stored, { description: 'aarsb overwritten?' });
            await ownDb.importAllEvents([sameId, fresh]);
            assert.strictEqual(await ownDb.countEvents(), countBefore + 1, 'the new row imported, the existing id skipped');
            const after = (await ownDb.exportAllEvents()).find((r) => r.eventid === 'aarsb-stored');
            assert.strictEqual(after.description, 'stored', 'the stored row is kept as it was');
          });
        });

        // Its own accounts: it runs alone as well as after the tests above.
        describe('importAllEvents() of rows naming another account', () => {
          const { PLATFORM_TRAIL_USER_ID } = require('../AuditStorage.ts');
          let ownUserId, otherUserId, ownDb;

          before(async () => {
            ownUserId = getUserId() + '-aaimu';
            otherUserId = getUserId() + '-aaimo';
            ownDb = await storage.forUser(ownUserId);
            await ownDb.createEvent({ id: 'aaimu-seed', streamIds: ['sq-stream-1'], type: 'test/test', time: 5000, created: 5000, createdBy: 'test', modified: 5000, modifiedBy: 'test' });
          });

          after(async () => {
            // A row the mutation wrote into the platform trail goes, whichever assertion stopped the test.
            if (storage.acceptsPlatformTrail?.() === true && typeof engineHooks.removePlatformTrailRows === 'function') {
              const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
              if (await trail.getOneEvent('aaimu-trail') != null) await engineHooks.removePlatformTrailRows(storage, ['aaimu-trail']);
            }
            if (cleanupFn) { await cleanupFn(ownUserId); await cleanupFn(otherUserId); }
          });

          // Mutation caught: a row written under the `user_id` it carries (a
          // crafted backup writing into the platform trail or another account's trail).
          it('[AAIMU] importAllEvents() writes every row in the trail it is called on, whatever user id a row names', async () => {
            const [seed] = (await ownDb.exportAllEvents()).filter((r) => r.eventid === 'aaimu-seed');
            assert.ok(seed != null, 'the row set up for this test');
            // A user id on the row where the engine's rows carry one (a database of all accounts).
            const naming = (eventid, userId) => Object.assign({}, seed, { eventid }, 'user_id' in seed ? { user_id: userId } : {});
            const countBefore = await ownDb.countEvents();
            await ownDb.importAllEvents([naming('aaimu-trail', PLATFORM_TRAIL_USER_ID), naming('aaimu-other', otherUserId)]);
            assert.strictEqual(await ownDb.countEvents(), countBefore + 2, 'both rows in this trail');
            assert.ok(await ownDb.getOneEvent('aaimu-trail') != null);
            assert.ok(await ownDb.getOneEvent('aaimu-other') != null);
            const otherDb = await storage.forUser(otherUserId);
            assert.strictEqual(await otherDb.getOneEvent('aaimu-other'), null, 'nothing in the other account\'s trail');
            if (storage.acceptsPlatformTrail?.() === true) {
              const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
              assert.strictEqual(await trail.getOneEvent('aaimu-trail'), null, 'nothing in the platform trail');
            }
          });
        });

        it('[SQ15] importAllEvents() with empty array must be a no-op', async () => {
          const countBefore = await userDb.countEvents();
          await userDb.importAllEvents([]);
          const countAfter = await userDb.countEvents();
          assert.strictEqual(countAfter, countBefore);
        });

        it('[SQ18] exportAllEventsStreamed() (when present) must yield the same raw rows as exportAllEvents()', async function () {
          if (typeof userDb.exportAllEventsStreamed !== 'function') return this.skip();
          const arrayRows = await userDb.exportAllEvents();
          const streamedRows = [];
          for await (const row of userDb.exportAllEventsStreamed()) streamedRows.push(row);
          // Both run the same SELECT with no ORDER BY, so compare as sets keyed
          // by eventid: an incidental scan-order difference is not a defect and
          // must not flake this.
          const byEventid = (a, b) => String(a.eventid).localeCompare(String(b.eventid));
          assert.deepStrictEqual([...streamedRows].sort(byEventid), [...arrayRows].sort(byEventid));
        });

        it('[SQ19] exportAllEventsStreamed() (when present) on an empty store must yield nothing', async function () {
          const emptyDb = await storage.forUser(getUserId() + '-empty-streamed');
          if (typeof emptyDb.exportAllEventsStreamed !== 'function') return this.skip();
          const rows = [];
          for await (const row of emptyDb.exportAllEventsStreamed()) rows.push(row);
          assert.strictEqual(rows.length, 0);
        });
      });

      describe('summarize()', () => {
        const { SUMMARY_BUDGET_ERROR_CODE } = require('../UserAuditDatabase.ts');
        const H = 3600;
        const OK = 'audit-log/pryv-api';
        const ERR = 'audit-log/pryv-api-error';
        // [id, time, action (undefined: none), type, access streams, extra fields]
        const rowsA = [
          ['s-r0', 36000, 'events.get', OK, ['access-c']],
          ['s-r1', 36005, 'events.get', OK, ['access-a']],
          ['s-r2', 36100, 'events.get', OK, ['access-a']],
          ['s-r3', 36200, 'events.get', ERR, ['access-b']],
          ['s-r8', 36300, undefined, OK, ['access-c']],
          ['s-r9', 36050, 'events.get', OK, ['access-a', 'access-h'], { headId: 's-r2' }],
          ['s-r10', 36060, 'events.get', OK, ['access-a', 'access-h'], { deleted: 36061 }],
          ['s-r4', 39600, 'events.create', OK, ['access-b']],
          ['s-t1', 39600, 'events.create', OK, ['access-b']],
          ['s-t2', 39600, 'events.create', ERR, ['access-b']],
          ['s-r11', 39601, 'events.get', OK, ['access-x_y']],
          ['s-r12', 39602, 'accesses.get', OK, ['access-xzy']],
          ['s-r13', 39603, 'events.get', OK, ['access-p%q']],
          ['s-r5', 43199.5, 'events.create', OK, ['access-a', 'access-a:2']],
          ['s-r6', 43200, 'events.get', OK, ['access-a']],
          ['s-r7', 35999, 'events.get', OK, ['access-a']]
        ];
        const rowsB = [
          ['s-b1', 36010, 'events.get', OK, ['access-a', 'access-b2']],
          ['s-b2', 36020, 'events.get', OK, ['access-b2']]
        ];
        const ALL_A = [
          '10|events.get|false|3', '10|events.get|true|1', '10|null|false|1',
          '11|accesses.get|false|1', '11|events.create|false|3', '11|events.create|true|1', '11|events.get|false|2',
          '12|events.get|false|1'
        ];
        const ACCESS_A = ['10|events.get|false|2', '11|events.create|false|1', '12|events.get|false|1'];

        let dbA, dbB;
        const userA = () => userId + '-sum';
        const userB = () => userId + '-sum2';

        async function insert (db, rows) {
          for (const [id, time, action, type, accessIds, extra] of rows) {
            const content = action === undefined ? {} : { action };
            const actionIds = action === undefined ? [] : ['action-' + action];
            await db.createEvent(Object.assign({
              id,
              streamIds: accessIds.concat(actionIds),
              type,
              time,
              content,
              created: time,
              createdBy: 'test',
              modified: time,
              modifiedBy: 'test'
            }, extra || {}));
          }
        }

        /** Groups as sorted `slot|action|error|count` strings. */
        function norm (groups) {
          assert.ok(Array.isArray(groups));
          return groups.map((g) => `${g.slot}|${g.action}|${g.error}|${g.count}`).sort();
        }

        async function summary (db, params) {
          return norm(await db.summarize(Object.assign({ fromTime: 10 * H, toTime: 13 * H, slotSeconds: H }, params)));
        }

        before(async () => {
          dbA = await storage.forUser(userA());
          dbB = await storage.forUser(userB());
          await insert(dbA, rowsA);
          await insert(dbB, rowsB);
        });

        after(async () => {
          await storage.deleteUser(userA());
          await storage.deleteUser(userB());
        });

        it('[ASQ1] must count head rows grouped by slot, action and outcome', async () => {
          assert.deepStrictEqual(await summary(dbA, {}), ALL_A);
          for (const g of await dbA.summarize({ fromTime: 10 * H, toTime: 13 * H, slotSeconds: H })) {
            assert.strictEqual(typeof g.slot, 'number');
            assert.strictEqual(typeof g.count, 'number');
            assert.strictEqual(typeof g.error, 'boolean');
            assert.ok(g.action === null || typeof g.action === 'string');
          }
          // Quarter-hour slots: 36000..36300 all fall in slot 40.
          assert.deepStrictEqual(await summary(dbA, { slotSeconds: 900, toTime: 36900 }),
            ['40|events.get|false|3', '40|events.get|true|1', '40|null|false|1']);
        });

        it('[ASQ2] must count the half-open range [fromTime, toTime)', async () => {
          assert.deepStrictEqual(await summary(dbA, { toTime: 12 * H }), ALL_A.filter((g) => !g.startsWith('12|')));
          assert.deepStrictEqual(await summary(dbA, { fromTime: 10 * H + 0.5, toTime: 11 * H }),
            ['10|events.get|false|2', '10|events.get|true|1', '10|null|false|1']);
          assert.deepStrictEqual(await summary(dbA, { fromTime: 12 * H, toTime: 12 * H }), []);
        });

        it('[ASQ3] must filter on access streams, matching ids literally', async () => {
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a'] }), ACCESS_A);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a:2'] }), ['11|events.create|false|1']);
          // A row carrying two of the given ids counts once.
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a', 'access-a:2'] }), ACCESS_A);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a', 'access-b'] }), [
            '10|events.get|false|2', '10|events.get|true|1', '11|events.create|false|3', '11|events.create|true|1', '12|events.get|false|1'
          ]);
          // `_` and `%` are not wildcards.
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-x_y'] }), ['11|events.get|false|1']);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-p%q'] }), ['11|events.get|false|1']);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-%'] }), []);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-unknown'] }), []);
        });

        it('[ASQ3B] must deny, never drop the filter, when the access filter is empty or unreadable', async () => {
          for (const accessStreamIds of [[], null, ['*'], ['access-a', '*'], [42], [''], 'access-a', {}]) {
            assert.deepStrictEqual(await summary(dbA, { accessStreamIds }), [], JSON.stringify(accessStreamIds));
          }
        });

        it('[ASQB] must deny an id holding a space, a non-ASCII character, or no letter or digit', async () => {
          for (const bad of ['access-a b', 'access-é', 'accèss-a', 'access-a\tb', '-:_', '%', '--']) {
            for (const accessStreamIds of [[bad], ['access-a', bad]]) {
              assert.deepStrictEqual(await summary(dbA, { accessStreamIds }), [], JSON.stringify(accessStreamIds));
            }
          }
          // The same ids, valid, still count.
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a'] }), ACCESS_A);
        });

        it('[ASQ8] must never count a row the same engine\'s getEvents would not list for the access filter', async () => {
          // Rows holding an id glued to another by a non-token character
          // (`/`, `%`): a full-text engine may list them for a prefix id,
          // the summary does not count them (the safe direction).
          const glued = [['s8-g1', ['foo/access-a8']], ['s8-g2', ['access-a8%b']], ['s8-g3', ['access-a8%c', 'other-x']]];
          const clean = [
            ['s8-1', ['Access-Mixed8']],
            ['s8-2', ['access-a8', 'access-a8:2']],
            ['s8-3', ['access-a8']],
            ['s8-4', ['xaccess-a8']],
            ['s8-5', ['access-a8x']],
            ['s8-6', ['access-a8.b']],
            ['s8-7', ['access-a8_b']]
          ];
          const asRows = (list) => list.map(([id, streams], i) => [id, 50000 + i, 'events.get', OK, streams]);
          const full = await storage.forUser(userId + '-sum8f');
          const cleanDb = await storage.forUser(userId + '-sum8c');
          try {
            await insert(full, asRows([...clean, ...glued]));
            await insert(cleanDb, asRows(clean));
            const requests = [
              ['access-mixed8'], ['ACCESS-MIXED8'], ['access-a8'], ['ACCESS-A8'], ['access-a8:2'], ['access-unknown8'],
              ['access-a8%c'], ['access-a8%'], ['access-a8_b'], ['access-a8_'], ['access-a8.b'],
              ['access-a8', 'access-a8:2'], ['access-a8', 'ACCESS-A8']
            ];
            const counted = async (db, ids) => (await db.summarize({ fromTime: 0, toTime: 100000, slotSeconds: H, accessStreamIds: ids }))
              .reduce((sum, g) => sum + g.count, 0);
            const listed = async (db, ids) => (await db.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ids }]] }] })).length;
            // Both match stored ids whole and case-sensitively: equal counts.
            for (const ids of requests) {
              const label = JSON.stringify(ids);
              assert.strictEqual(await counted(full, ids), await listed(full, ids), label + ': equal to what getEvents lists');
              assert.strictEqual(await counted(cleanDb, ids), await listed(cleanDb, ids), label + ': equal without glued rows');
            }
            // Letter case is part of the id.
            for (const [ids, n] of [[['Access-Mixed8'], 1], [['access-mixed8'], 0], [['ACCESS-MIXED8'], 0], [['ACCESS-A8'], 0], [['access-a8'], 2], [['access-a8', 'ACCESS-A8'], 2]]) {
              assert.strictEqual(await counted(cleanDb, ids), n, JSON.stringify(ids));
            }
            // `%` and `_` are literal.
            assert.strictEqual(await counted(full, ['access-a8%']), 0);
            assert.strictEqual(await counted(full, ['access-a8%c']), 1);
            assert.strictEqual(await counted(full, ['access-a8_']), 0);
            assert.strictEqual(await counted(full, ['access-a8_b']), 1);
            // A row carrying two requested ids counts once.
            assert.strictEqual(await counted(cleanDb, ['access-a8', 'access-a8:2']), 2);
            assert.strictEqual(await counted(cleanDb, ['access-a8:2']), 1);
          } finally {
            await storage.deleteUser(userId + '-sum8f');
            await storage.deleteUser(userId + '-sum8c');
          }
        });

        it('[ASQ4] must not count history or deleted rows', async () => {
          assert.deepStrictEqual(await summary(dbA, { fromTime: 36040, toTime: 36070 }), []);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-h'] }), []);
        });

        it('[ASQ5] must never count another user\'s rows', async () => {
          assert.deepStrictEqual(await summary(dbA, {}), ALL_A);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-b2'] }), []);
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-a'] }), ACCESS_A);
          // Two ids: a disjunction must stay bound to this user on every branch.
          assert.deepStrictEqual(await summary(dbA, { accessStreamIds: ['access-b2', 'access-a'] }), ACCESS_A);
          assert.deepStrictEqual(await summary(dbB, {}), ['10|events.get|false|2']);
          assert.deepStrictEqual(await summary(dbB, { accessStreamIds: ['access-a'] }), ['10|events.get|false|1']);
        });

        it('[ASQ6] windowed engines must give the same groups whatever the window size', async function () {
          if (typeof engineHooks.setSummaryChunkRows !== 'function') return this.skip();
          const cases = [{}, { accessStreamIds: ['access-a', 'access-b'] }, { accessStreamIds: ['access-a'] }, { fromTime: 0, toTime: 100 * H }];
          const reference = [];
          for (const params of cases) reference.push(await summary(dbA, params));
          for (const rows of [1, 3]) {
            const previous = engineHooks.setSummaryChunkRows(rows);
            try {
              for (let i = 0; i < cases.length; i++) {
                assert.deepStrictEqual(await summary(dbA, cases[i]), reference[i], `window ${rows}, case ${i}`);
              }
            } finally {
              engineHooks.setSummaryChunkRows(previous);
            }
          }
          assert.deepStrictEqual(reference[0], ALL_A);
        });

        it('[ASQ7] must throw the budget error once the deadline has passed', async () => {
          for (const accessStreamIds of [undefined, ['access-a']]) {
            await assert.rejects(
              dbA.summarize({ fromTime: 10 * H, toTime: 13 * H, slotSeconds: H, accessStreamIds, deadline: Date.now() - 1 }),
              (err) => err.code === SUMMARY_BUDGET_ERROR_CODE);
          }
          assert.deepStrictEqual(await summary(dbA, { deadline: Date.now() + 60_000 }), ALL_A);
        });
      });

      describe('platform trail (when acceptsPlatformTrail())', () => {
        const { PLATFORM_TRAIL_USER_ID } = require('../AuditStorage.ts');
        const written = [];
        let n = 0;

        function trailEvent () {
          const id = 'sqpt-' + Date.now().toString(36) + '-' + (++n);
          written.push(id);
          return { id, streamIds: ['action-system.createUser', 'access-admin'], type: 'audit-log/pryv-api', time: 5000 + n, created: 5000, createdBy: 'system', modified: 5000, modifiedBy: 'system', content: { action: 'system.createUser', record: { subject: { via: 'admin-key' } } } };
        }

        before(function () {
          if (typeof storage.acceptsPlatformTrail !== 'function' || storage.acceptsPlatformTrail() !== true) return this.skip();
        });

        after(async () => {
          if (typeof storage.refuseUnindexedUsers === 'function') storage.refuseUnindexedUsers(false);
          if (written.length > 0 && typeof engineHooks.removePlatformTrailRows === 'function') await engineHooks.removePlatformTrailRows(storage, written);
        });

        // audit.onUserDelete `erase` (refuse) and `keep` (accept): the trail is written and read back in both.
        for (const refuse of [true, false]) {
          it(`[SQPT1] writes and reads back the trail with records of unindexed ids ${refuse ? 'refused' : 'accepted'}`, async () => {
            if (typeof storage.refuseUnindexedUsers === 'function') storage.refuseUnindexedUsers(refuse);
            const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
            const event = trailEvent();
            await trail.createEvent(event);
            const back = await trail.getOneEvent(event.id);
            assert.ok(back != null, 'read back');
            assert.deepStrictEqual(back.content, event.content);
            const listed = await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-system.createUser'] }]] }] });
            assert.ok(listed.some((e) => e.id === event.id), 'listed by its action stream');
          });
        }

        it('[SQPT2] refuses to delete the trail as an account, and keeps it', async () => {
          const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
          const event = trailEvent();
          await trail.createEvent(event);
          await assert.rejects(storage.deleteUser(PLATFORM_TRAIL_USER_ID), (err) => err.code === 'PLATFORM_TRAIL_NOT_AN_ACCOUNT');
          assert.ok(await (await storage.forUser(PLATFORM_TRAIL_USER_ID)).getOneEvent(event.id) != null, 'still there');
        });

        it('[SQPT3] where unindexed ids are refused, an ordinary unknown id (also one close to the reserved one) is still refused', async function () {
          if (typeof storage.refuseUnindexedUsers !== 'function' || storage.refuseUnindexedUsers(true) !== true) return this.skip();
          try {
            for (const other of [getUserId() + '-sqpt', PLATFORM_TRAIL_USER_ID + '-x', 'x' + PLATFORM_TRAIL_USER_ID, PLATFORM_TRAIL_USER_ID.toUpperCase(), PLATFORM_TRAIL_USER_ID + ' ']) {
              await assert.rejects((await storage.forUser(other)).createEvent(trailEvent()), JSON.stringify(other));
            }
          } finally {
            storage.refuseUnindexedUsers(false);
          }
        });
      });

      // Retention: the oldest prefix of a trail, up to a boundary read first.
      describe('pruneRange() / pruneThrough() (when present)', () => {
        let pruneUserId, otherUserId, pruneDb, otherDb;
        // Times with ties: ids order the records sharing a time.
        const RECORDS = [
          ['p-a', 100], ['p-b', 200], ['p-c', 200], ['p-d', 200], ['p-e', 300], ['p-f', 400], ['p-g', 500]
        ];
        const record = (id, time, n) => ({
          id,
          streamIds: ['access-prune-' + (n % 2), 'action-prune.' + id],
          type: 'audit-log/pryv-api',
          time,
          created: time,
          createdBy: 'test',
          modified: time,
          modifiedBy: 'test'
        });

        before(async function () {
          pruneUserId = getUserId() + '-prune';
          pruneDb = await storage.forUser(pruneUserId);
          if (typeof pruneDb.pruneRange !== 'function' && typeof pruneDb.pruneThrough !== 'function') return this.skip();
          otherUserId = getUserId() + '-prune-other';
          otherDb = await storage.forUser(otherUserId);
        });

        beforeEach(async function () {
          if (pruneDb == null || typeof pruneDb.pruneRange !== 'function') return;
          for (const db of [pruneDb, otherDb]) {
            await db.deleteEvents({ query: [] });
            // Inserted out of order: the order is the records', not the insertion's.
            for (const [n, [id, time]] of [...RECORDS.entries()].reverse()) await db.createEvent(record(id, time, n));
          }
        });

        after(async () => {
          if (cleanupFn && pruneUserId != null) await cleanupFn(pruneUserId);
          if (cleanupFn && otherUserId != null) await cleanupFn(otherUserId);
        });

        const ids = async (db) => (await db.getEvents({ query: [], options: { sort: { time: 1 } } })).map((e) => e.id).sort();

        it('[ATRP1] an engine implements both or neither', () => {
          assert.strictEqual(typeof pruneDb.pruneRange, 'function');
          assert.strictEqual(typeof pruneDb.pruneThrough, 'function');
        });

        it('[ATRP2] pruneRange() reads the oldest prefix before a time: count, first and last in the order (time, id), capped, nothing removed', async () => {
          assert.deepStrictEqual(await pruneDb.pruneRange(300, 100), { count: 4, first: { time: 100, id: 'p-a' }, last: { time: 200, id: 'p-d' } });
          assert.deepStrictEqual(await pruneDb.pruneRange(300, 2), { count: 2, first: { time: 100, id: 'p-a' }, last: { time: 200, id: 'p-b' } });
          assert.deepStrictEqual(await pruneDb.pruneRange(100, 100), { count: 0, first: null, last: null }, 'the bound is exclusive');
          assert.strictEqual((await ids(pruneDb)).length, RECORDS.length, 'a read only');
        });

        it('[ATRP3] pruneThrough() removes the prefix through the boundary only: a record sharing its time but ordered after it stays', async () => {
          assert.deepStrictEqual(await pruneDb.pruneThrough({ time: 200, id: 'p-c' }, 1000), { removed: 3 });
          assert.deepStrictEqual(await ids(pruneDb), ['p-d', 'p-e', 'p-f', 'p-g']);
          assert.deepStrictEqual(await pruneDb.pruneRange(1000, 100), { count: 4, first: { time: 200, id: 'p-d' }, last: { time: 500, id: 'p-g' } });
        });

        it('[ATRP4] pruneThrough() honours its limit, the oldest first; repeated calls drain the prefix, then remove nothing', async () => {
          const boundary = (await pruneDb.pruneRange(400, 100)).last;
          assert.deepStrictEqual(boundary, { time: 300, id: 'p-e' });
          assert.deepStrictEqual(await pruneDb.pruneThrough(boundary, 2), { removed: 2 });
          assert.deepStrictEqual(await ids(pruneDb), ['p-c', 'p-d', 'p-e', 'p-f', 'p-g']);
          assert.deepStrictEqual(await pruneDb.pruneThrough(boundary, 2), { removed: 2 });
          assert.deepStrictEqual(await pruneDb.pruneThrough(boundary, 2), { removed: 1 });
          assert.deepStrictEqual(await pruneDb.pruneThrough(boundary, 2), { removed: 0 });
          assert.deepStrictEqual(await ids(pruneDb), ['p-f', 'p-g']);
        });

        it('[ATRP5] another trail is untouched', async () => {
          await pruneDb.pruneThrough({ time: 1000, id: 'z' }, 1000);
          assert.deepStrictEqual(await ids(pruneDb), []);
          assert.deepStrictEqual(await ids(otherDb), RECORDS.map(([id]) => id).sort());
        });

        it('[ATRP7] a record without a time is never in a prefix; history and deleted rows are part of it', async () => {
          await pruneDb.createEvent({ ...record('p-notime', 0, 0), time: undefined });
          await pruneDb.createEvent({ ...record('p-deleted', 150, 0), deleted: 160 });
          await pruneDb.createEvent({ ...record('p-version', 150, 0), headId: 'p-a' });
          assert.deepStrictEqual(await pruneDb.pruneRange(1e12, 100), { count: 9, first: { time: 100, id: 'p-a' }, last: { time: 500, id: 'p-g' } });
          assert.deepStrictEqual(await pruneDb.pruneRange(200, 100), { count: 3, first: { time: 100, id: 'p-a' }, last: { time: 150, id: 'p-version' } });
          assert.deepStrictEqual(await pruneDb.pruneThrough({ time: 1e12, id: '￿' }, 1000), { removed: 9 });
          assert.ok((await pruneDb.getOneEvent('p-notime')) != null, 'the record without a time stays');
          assert.deepStrictEqual(await pruneDb.pruneRange(1e12, 100), { count: 0, first: null, last: null });
        });

        it('[ATRP6] a removed record is no longer listed by its access or action stream', async () => {
          await pruneDb.pruneThrough({ time: 200, id: 'p-d' }, 1000);
          const byAction = await pruneDb.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-prune.p-b'] }]] }] });
          assert.deepStrictEqual(byAction, []);
          const byAccess = await pruneDb.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['access-prune-0'] }]] }], options: { sort: { time: 1 } } });
          assert.deepStrictEqual(byAccess.map((e) => e.id), ['p-e', 'p-g']);
          const actions = (await pruneDb.getAllActions()).map((r) => r.term).sort();
          assert.deepStrictEqual(actions, ['action-prune.p-e', 'action-prune.p-f', 'action-prune.p-g']);
          const accesses = (await pruneDb.getAllAccesses()).map((r) => r.term).sort();
          assert.deepStrictEqual(accesses, ['access-prune-0', 'access-prune-1']);
          // p-g alone left: access-prune-1 (p-f's) drops out.
          await pruneDb.pruneThrough({ time: 400, id: 'p-f' }, 1000);
          assert.deepStrictEqual((await pruneDb.getAllAccesses()).map((r) => r.term), ['access-prune-0']);
          assert.deepStrictEqual((await pruneDb.getAllActions()).map((r) => r.term), ['action-prune.p-g']);
        });
      });

      // A retention's walk over the trails of a store: those holding a record older than a time.
      describe('auditTrailsDueBefore() (when present)', () => {
        const { PLATFORM_TRAIL_USER_ID } = require('../AuditStorage.ts');
        let base;
        const mine = (ids) => ids.filter((id) => id.startsWith(base));
        const ptIds = [];
        const record = (id, time) => ({ id, streamIds: ['access-due', 'action-events.get'], type: 'audit-log/pryv-api', time, created: 1, createdBy: 'test', modified: 1, modifiedBy: 'test' });

        before(async function () {
          if (typeof storage.auditTrailsDueBefore !== 'function') return this.skip();
          base = getUserId() + '-due-';
          // d1: one record at 100; d2: records at 300 only; d3: records at 150 and 500; d4: a record without a time.
          await (await storage.forUser(base + 'd1')).createEvent(record('due-d1', 100));
          await (await storage.forUser(base + 'd2')).createEvent(record('due-d2', 300));
          const d3 = await storage.forUser(base + 'd3');
          await d3.createEvent(record('due-d3a', 500));
          await d3.createEvent(record('due-d3b', 150));
          await (await storage.forUser(base + 'd4')).createEvent({ ...record('due-d4', 0), time: undefined });
        });

        after(async () => {
          if (base == null) return;
          if (cleanupFn) for (const d of ['d1', 'd2', 'd3', 'd4']) await cleanupFn(base + d);
          if (ptIds.length > 0 && typeof engineHooks.removePlatformTrailRows === 'function') await engineHooks.removePlatformTrailRows(storage, ptIds);
        });

        it('[ATDB1] lists, in order, the trails holding a record strictly older than the time, never one without a dated record', async () => {
          const all = await storage.auditTrailsDueBefore(200, null, 1_000_000);
          assert.deepStrictEqual(mine(all.due), [base + 'd1', base + 'd3'], 'in order');
          assert.deepStrictEqual(all.notOpened.filter((n) => n.userId.startsWith(base)), []);
          assert.deepStrictEqual(mine(all.failed), [], 'every trail examined');
          assert.strictEqual(all.next, null, 'not a full page');
          assert.deepStrictEqual(mine((await storage.auditTrailsDueBefore(100, null, 1_000_000)).due), [], 'the bound is exclusive');
          assert.deepStrictEqual(mine((await storage.auditTrailsDueBefore(1e12, null, 1_000_000)).due), [base + 'd1', base + 'd2', base + 'd3']);
        });

        it('[ATDB2] pages by keyset: at most `limit` trails after the cursor, and the cursor of the next page', async () => {
          const p1 = await storage.auditTrailsDueBefore(200, base, 1);
          assert.deepStrictEqual([p1.due, p1.next], [[base + 'd1'], base + 'd1']);
          const p2 = await storage.auditTrailsDueBefore(200, p1.next, 1);
          assert.deepStrictEqual([p2.due, p2.next], [[base + 'd3'], base + 'd3']);
          const p3 = await storage.auditTrailsDueBefore(200, p2.next, 1);
          assert.deepStrictEqual(mine(p3.due), [], 'nothing of these trails after the last one');
          assert.deepStrictEqual(mine((await storage.auditTrailsDueBefore(200, base + 'd1', 10)).due), [base + 'd3'], 'the cursor is exclusive');
        });

        it('[ATDB3] the platform trail is listed like any trail (the caller filters it)', async function () {
          if (typeof storage.acceptsPlatformTrail !== 'function' || storage.acceptsPlatformTrail() !== true) return this.skip();
          const id = 'atdb3-' + Date.now().toString(36);
          ptIds.push(id);
          await (await storage.forUser(PLATFORM_TRAIL_USER_ID)).createEvent({ ...record(id, 10), streamIds: ['access-admin', 'action-system.createUser'] });
          assert.ok((await storage.auditTrailsDueBefore(20, null, 1_000_000)).due.includes(PLATFORM_TRAIL_USER_ID));
        });
      });

      // The default audit read of an app token: its own access among the
      // records of many. Ids follow the insertion order, so the tie order of
      // both engines (time then eventid, time then insertion) is the same.
      describe('getEvents() of one access among many records', () => {
        let ownUserId;
        let ownDb;
        const pad = (i) => String(i).padStart(3, '0');

        before(async () => {
          ownUserId = getUserId() + '-one-access';
          ownDb = await storage.forUser(ownUserId);
          for (let i = 0; i < 60; i++) {
            await ownDb.createEvent({
              id: 'oa-' + pad(i),
              streamIds: i % 3 === 0 ? ['access-mine', 'action-events.get'] : ['access-other-' + (i % 5), 'action-events.get'],
              type: 'audit-log/pryv-api',
              time: 7000 + Math.floor(i / 6),
              created: 7000,
              createdBy: 'test',
              modified: 7000,
              modifiedBy: 'test'
            });
          }
        });

        after(async () => {
          if (cleanupFn) await cleanupFn(ownUserId);
        });

        it('[ASQC] must page the access\'s records by time, ties included, in both directions', async () => {
          const mine = [];
          for (let i = 0; i < 60; i += 3) mine.push('oa-' + pad(i));
          const query = () => [
            { type: 'equal', content: { field: 'trashed', value: false } },
            { type: 'streamsQuery', content: [[{ any: ['access-mine'] }]] }
          ];
          for (const [time, expected] of [[-1, [...mine].reverse()], [1, mine]]) {
            for (const skip of [0, 3, 6, 18]) {
              const page = await ownDb.getEvents({ query: query(), options: { sort: { time }, limit: 3, skip } });
              assert.deepStrictEqual(page.map((e) => e.id), expected.slice(skip, skip + 3), `time ${time} skip ${skip}`);
            }
          }
          const accesses = (await ownDb.getAllAccesses()).map((r) => r.term).sort();
          assert.deepStrictEqual(accesses, ['access-mine', 'access-other-1', 'access-other-2', 'access-other-3', 'access-other-4', 'access-other-0'].sort());
        });
      });

      // The answers the contract pins (UserAuditDatabase.ts): the same on
      // every engine.
      describe('[AUDP] answers pinned by the contract', () => {
        let pinUserId, pinDb;
        const rec = (id, extra = {}) => ({ id, streamIds: ['access-p', 'action-p'], type: 'test/test', time: 1000, created: 1000, createdBy: 'test', modified: 1000, modifiedBy: 'test', ...extra });

        before(async () => {
          pinUserId = getUserId() + '-pin';
          pinDb = await storage.forUser(pinUserId);
          await pinDb.createEvent(rec('audp-head'));
          await pinDb.createEvent(rec('audp-version', { headId: 'audp-head', modified: 999 }));
          await pinDb.createEvent(rec('audp-gone', { deleted: 1500 }));
        });

        after(async () => {
          if (cleanupFn) await cleanupFn(pinUserId);
        });

        it('[AUDP1] countEvents() counts every row: history versions and deleted rows included', async () => {
          assert.strictEqual(await pinDb.countEvents(), 3);
        });

        it('[AUDP2] getOneEvent() answers the head row, never a history version', async () => {
          assert.strictEqual((await pinDb.getOneEvent('audp-head')).id, 'audp-head');
          assert.strictEqual(await pinDb.getOneEvent('audp-version'), null);
          assert.strictEqual(await pinDb.getOneEvent('audp-none'), null);
        });

        it('[AUDP3] updateEvent() of an id no row has: null, nothing written', async () => {
          assert.strictEqual(await pinDb.updateEvent('audp-none', rec('audp-none', { type: 'test/other' })), null);
          assert.strictEqual(await pinDb.countEvents(), 3);
          const updated = await pinDb.updateEvent('audp-head', rec('audp-head', { type: 'test/other' }));
          assert.strictEqual(updated.type, 'test/other');
        });

        it('[AUDP4] deleteEvents() answers how many rows went, `{ changes }`, a stream query included', async () => {
          await pinDb.createEvent(rec('audp-del-1', { streamIds: ['access-d', 'action-p'] }));
          await pinDb.createEvent(rec('audp-del-2', { streamIds: ['access-d', 'action-p'] }));
          const byStream = await pinDb.deleteEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['access-d'] }]] }] });
          assert.deepStrictEqual(byStream, { changes: 2 });
          const none = await pinDb.deleteEvents({ query: [{ type: 'equal', content: { field: 'id', value: 'audp-none' } }] });
          assert.deepStrictEqual(none, { changes: 0 });
        });

        it('[AUDP5] a stream query item holding both `any` and `not` is refused with an error', async () => {
          const query = [{ type: 'streamsQuery', content: [[{ any: ['access-p'], not: ['action-p'] }]] }];
          await assert.rejects(async () => await pinDb.getEvents({ query }), /exactly one non-empty any or not/);
        });
      });

      it('[SQ16] deleteUser() must remove the user database', async () => {
        const deleteUserId = getUserId() + '-del';
        const delDb = await storage.forUser(deleteUserId);
        await delDb.createEvent({
          id: 'sq-del-event',
          streamIds: ['sq-stream'],
          type: 'test/test',
          time: 1000,
          created: 1000,
          createdBy: 'test',
          modified: 1000,
          modifiedBy: 'test'
        });
        await storage.deleteUser(deleteUserId);
        // After deletion, forUser should return a fresh empty database
        const freshDb = await storage.forUser(deleteUserId);
        assert.strictEqual(await freshDb.countEvents(), 0);
        await storage.deleteUser(deleteUserId);
      });
    });
  });
}
