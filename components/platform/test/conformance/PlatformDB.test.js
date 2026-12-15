/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * PlatformDB conformance test suite.
 * @param {Function} getDB - async function returning an initialized PlatformDB instance
 */
export default function conformanceTests (getDB) {
  const assert = require('node:assert');
  const cuid = require('cuid');
  const { uniqueName } = require('test-helpers/src/uniqueName.ts');

  describe('PlatformDB conformance', () => {
    let db;

    before(async () => {
      db = await getDB();
    });

    afterEach(async () => {
      await db.deleteAll();
    });

    describe('setUserUniqueField() / getUsersUniqueField()', () => {
      it('must set and retrieve a unique field', async () => {
        const username = 'user-' + cuid();
        const email = 'test-' + cuid() + '@example.com';
        await db.setUserUniqueField(username, 'email', email);

        const result = await db.getUsersUniqueField('email', email);
        assert.strictEqual(result, username);
      });

      it('must return null for non-existing unique field', async () => {
        const result = await db.getUsersUniqueField('email', 'nonexist-' + cuid());
        assert.strictEqual(result, null);
      });
    });

    describe('setUserUniqueFieldIfNotExists()', () => {
      it('must set a new unique field and return true', async () => {
        const username = 'user-' + cuid();
        const email = 'ifne-' + cuid() + '@example.com';
        const result = await db.setUserUniqueFieldIfNotExists(username, 'email', email);
        assert.strictEqual(result, true);

        const stored = await db.getUsersUniqueField('email', email);
        assert.strictEqual(stored, username);
      });

      it('must return false when field already exists for different user', async () => {
        const user1 = 'user1-' + cuid();
        const user2 = 'user2-' + cuid();
        const email = 'dup-' + cuid() + '@example.com';

        await db.setUserUniqueFieldIfNotExists(user1, 'email', email);
        const result = await db.setUserUniqueFieldIfNotExists(user2, 'email', email);
        assert.strictEqual(result, false);

        // Original value unchanged
        const stored = await db.getUsersUniqueField('email', email);
        assert.strictEqual(stored, user1);
      });

      it('must return true when re-setting for the same user', async () => {
        const username = 'user-' + cuid();
        const email = 'same-' + cuid() + '@example.com';

        await db.setUserUniqueFieldIfNotExists(username, 'email', email);
        const result = await db.setUserUniqueFieldIfNotExists(username, 'email', email);
        assert.strictEqual(result, true);
      });
    });

    describe('[MUVAL] multiple unique values per (user, field)', () => {
      // Uniqueness rows are keyed (field, value) -> username, so one user can
      // own several values under the same field at once (e.g. more than one
      // verified email). These pin that the row model tolerates N values per
      // (user, field) and that per-value delete + enumeration behave.
      it('[MUV01] one user owns several values under one field simultaneously', async () => {
        const username = 'user-' + cuid();
        const emails = [1, 2, 3].map(() => 'multi-' + cuid() + '@example.com');
        for (const email of emails) {
          await db.setUserUniqueField(username, 'email', email);
        }
        for (const email of emails) {
          assert.strictEqual(await db.getUsersUniqueField('email', email), username);
        }
      });

      it('[MUV02] a second value reserved by another user conflicts independently', async () => {
        const user1 = 'user1-' + cuid();
        const user2 = 'user2-' + cuid();
        const owned = 'owned-' + cuid() + '@example.com';
        const free = 'free-' + cuid() + '@example.com';
        // user1 already owns one email value.
        assert.strictEqual(await db.setUserUniqueFieldIfNotExists(user1, 'email', owned), true);
        // user2 cannot take that value, but can reserve a different one.
        assert.strictEqual(await db.setUserUniqueFieldIfNotExists(user2, 'email', owned), false);
        assert.strictEqual(await db.setUserUniqueFieldIfNotExists(user2, 'email', free), true);
        assert.strictEqual(await db.getUsersUniqueField('email', owned), user1);
        assert.strictEqual(await db.getUsersUniqueField('email', free), user2);
      });

      it('[MUV03] deleting one value leaves the user\'s other values intact', async () => {
        const username = 'user-' + cuid();
        const keep = 'keep-' + cuid() + '@example.com';
        const drop = 'drop-' + cuid() + '@example.com';
        await db.setUserUniqueField(username, 'email', keep);
        await db.setUserUniqueField(username, 'email', drop);
        await db.deleteUserUniqueField('email', drop);
        assert.strictEqual(await db.getUsersUniqueField('email', drop), null);
        assert.strictEqual(await db.getUsersUniqueField('email', keep), username);
      });

      it('[MUV04] getAllWithPrefix enumerates every value a user owns for a field', async () => {
        const username = 'user-' + cuid();
        const emails = new Set([1, 2, 3].map(() => 'enum-' + cuid() + '@example.com'));
        for (const email of emails) {
          await db.setUserUniqueField(username, 'email', email);
        }
        const mine = (await db.getAllWithPrefix('user'))
          .filter(e => e.isUnique === true && e.field === 'email' && e.username === username)
          .map(e => e.value);
        assert.strictEqual(mine.length, emails.size);
        for (const email of emails) {
          assert.ok(mine.includes(email), 'enumeration missing ' + email);
        }
      });

      it('[MUV05] getAllForUser answers exactly the unique and indexed rows of one user', async () => {
        const username = 'own' + cuid().toLowerCase();
        const longer = 'x' + username; // ends with the same characters
        await db.setUserUniqueField(username, 'email', username + '@example.com');
        await db.setUserUniqueField(username, 'alias', 'r-' + username);
        await db.setUserIndexedField(username, 'language', 'fr');
        await db.setUserUniqueField(longer, 'email', longer + '@example.com');
        await db.setUserIndexedField(longer, 'language', 'de');
        const key = (e) => [e.isUnique, e.field, e.username, e.value].join('|');
        const mine = (await db.getAllForUser(username)).map(key).sort();
        assert.deepStrictEqual(mine, [
          [false, 'language', username, 'fr'].join('|'),
          [true, 'alias', username, 'r-' + username].join('|'),
          [true, 'email', username, username + '@example.com'].join('|')
        ].sort());
        assert.deepStrictEqual(await db.getAllForUser('nobody' + cuid().toLowerCase()), []);
      });

      it('[MUV06] a unique value holding `/` (an email local part, an identity provider subject) is read whole: listed, exported, and removed by its own key', async () => {
        const username = 'slash' + cuid().toLowerCase();
        const email = 'a/b-' + username + '@x.example';
        const sub = 'https://idp.example/u/' + username;
        await db.setUserUniqueField(username, 'email', email);
        await db.setUserUniqueField(username, 'sso-idp', sub);
        const key = (e) => [e.isUnique, e.field, e.username, e.value].join('|');
        const expected = [[true, 'email', username, email].join('|'), [true, 'sso-idp', username, sub].join('|')].sort();
        assert.deepStrictEqual((await db.getAllForUser(username)).map(key).sort(), expected);
        assert.deepStrictEqual((await db.getAllWithPrefix('user-unique/')).filter((e) => e.username === username).map(key).sort(), expected);
        assert.deepStrictEqual((await db.exportAll()).filter((e) => e.username === username).map(key).sort(), expected);
        // What a deletion does: each row the account owns, removed by its (field, value).
        for (const e of await db.getAllForUser(username)) await db.deleteUserUniqueField(e.field, e.value);
        assert.strictEqual(await db.getUsersUniqueField('email', email), null, 'the address is free');
        assert.strictEqual(await db.getUsersUniqueField('sso-idp', sub), null, 'the subject is free');
        // An export imports back whole.
        await db.importAll([{ isUnique: true, field: 'sso-idp', username, value: sub }]);
        assert.strictEqual(await db.getUsersUniqueField('sso-idp', sub), username);
      });
    });

    describe('[ANYC] getUsersUniqueFieldAnyCase()', () => {
      const values = (rows) => rows.map((r) => r.value + '=' + r.username).sort();
      const NBSP = String.fromCharCode(0xa0);
      const IDEO_SPACE = String.fromCharCode(0x3000);

      it('[ANYC1] answers the rows of the field that hold the value in any case and with surrounding spaces, each with its stored value and owner', async () => {
        const id = cuid().toLowerCase();
        const a = 'a-' + id;
        const b = 'b-' + id;
        await db.setUserUniqueField(a, 'email', 'user-' + id + '@case.example');
        await db.setUserUniqueField(b, 'email', 'USER-' + id.toUpperCase() + '@Case.Example');
        await db.setUserUniqueField(b, 'email', ' User-' + id + '@case.example\t');
        // White space JavaScript trims beyond ASCII (no-break space, ideographic space).
        await db.setUserUniqueField(b, 'email', NBSP + 'user-' + id + '@CASE.example' + IDEO_SPACE);
        // Other values, another field, a longer value: not matched.
        await db.setUserUniqueField(a, 'email', 'user-' + id + '@case.example.org');
        await db.setUserUniqueField(a, 'email', 'other-' + id + '@case.example');
        await db.setUserUniqueField(a, 'emailx', 'user-' + id + '@case.example');
        assert.deepStrictEqual(values(await db.getUsersUniqueFieldAnyCase('email', 'user-' + id + '@case.example')), [
          ' User-' + id + '@case.example\t=' + b,
          NBSP + 'user-' + id + '@CASE.example' + IDEO_SPACE + '=' + b,
          'USER-' + id.toUpperCase() + '@Case.Example=' + b,
          'user-' + id + '@case.example=' + a
        ].sort());
        assert.deepStrictEqual(await db.getUsersUniqueFieldAnyCase('email', 'nobody-' + id + '@case.example'), []);
      });

      it('[ANYC2] the LIKE wildcards of a value are compared as characters; a character outside ASCII matches the row of the other case', async () => {
        const id = cuid().toLowerCase();
        await db.setUserUniqueField('u-' + id, 'email', 'a_b%' + id + '@x.example');
        await db.setUserUniqueField('v-' + id, 'email', 'axb' + id + '@x.example');
        assert.deepStrictEqual(values(await db.getUsersUniqueFieldAnyCase('email', 'A_B%' + id + '@x.example')), ['a_b%' + id + '@x.example=u-' + id]);
        await db.setUserUniqueField('w-' + id, 'email', 'JOSÉ' + id + '@x.example');
        const found = values(await db.getUsersUniqueFieldAnyCase('email', 'josé' + id + '@x.example'));
        assert.ok(found.includes('JOSÉ' + id + '@x.example=w-' + id), JSON.stringify(found));
      });
    });

    describe('setUserIndexedField() / getUserIndexedField()', () => {
      it('must set and retrieve an indexed field', async () => {
        const username = 'user-' + cuid();
        await db.setUserIndexedField(username, 'lang', 'en');

        const result = await db.getUserIndexedField(username, 'lang');
        assert.strictEqual(result, 'en');
      });

      it('must return null for non-existing indexed field', async () => {
        const result = await db.getUserIndexedField('nonexist-' + cuid(), 'lang');
        assert.strictEqual(result, null);
      });
    });

    describe('deleteUserUniqueField()', () => {
      it('must delete a unique field', async () => {
        const username = 'user-' + cuid();
        const email = 'del-' + cuid() + '@example.com';
        await db.setUserUniqueField(username, 'email', email);
        await db.deleteUserUniqueField('email', email);

        const result = await db.getUsersUniqueField('email', email);
        assert.strictEqual(result, null);
      });

      it('[UVCD6] a unique row is the key `user-unique/<field>/<value>`: an owner-guarded compare-and-delete removes it only for its owner', async () => {
        const username = 'user-' + cuid();
        const email = 'cad-' + cuid() + '@example.com/x';
        await db.setUserUniqueField(username, 'email', email);
        const key = 'user-unique/email/' + email;
        assert.strictEqual(await db.replacePlatformKvIfValue(key, 'someone-else', null), false);
        assert.strictEqual(await db.getUsersUniqueField('email', email), username);
        assert.strictEqual(await db.replacePlatformKvIfValue(key, username, null), true);
        assert.strictEqual(await db.getUsersUniqueField('email', email), null);
      });
    });

    describe('deleteUserIndexedField()', () => {
      it('must delete an indexed field', async () => {
        const username = 'user-' + cuid();
        await db.setUserIndexedField(username, 'lang', 'fr');
        await db.deleteUserIndexedField(username, 'lang');

        const result = await db.getUserIndexedField(username, 'lang');
        assert.strictEqual(result, null);
      });
    });

    describe('getAllWithPrefix()', () => {
      it('must return all entries', async () => {
        const u1 = 'user1-' + cuid();
        const u2 = 'user2-' + cuid();
        await db.setUserUniqueField(u1, 'email', u1 + '@test.com');
        await db.setUserIndexedField(u2, 'lang', 'de');

        const all = await db.getAllWithPrefix('user');
        assert.ok(Array.isArray(all));
        assert.ok(all.length >= 2);
      });
    });

    describe('deleteAll()', () => {
      it('must delete all entries', async () => {
        await db.setUserIndexedField('u-' + cuid(), 'lang', 'en');
        await db.deleteAll();

        const all = await db.getAllWithPrefix('user');
        assert.strictEqual(all.length, 0);
      });
    });

    describe('close() / isClosed()', () => {
      it('isClosed() must return false when open', () => {
        assert.strictEqual(db.isClosed(), false);
      });
    });

    describe('bumpWindowedCounter()', () => {
      it('[PDWC1] counts up to max then refuses until the window ends; release gives one back', async () => {
        const key = 'pdwc-' + cuid();
        const now = 1_000_000;
        for (let i = 0; i < 3; i++) assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + i), null);
        assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + 10), now + 60_000);
        await db.releaseWindowedCounter(key);
        assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + 11), null);
        assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + 12), now + 60_000);
        // a new window opens at the first count after the end
        assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + 60_000), null);
        assert.strictEqual(await db.bumpWindowedCounter(key, 3, 60_000, now + 60_001), null);
      });

      it('[PDWC2] concurrent bumps at max-1: exactly one counts', async () => {
        const key = 'pdwc-' + cuid();
        const now = Date.now();
        for (let i = 0; i < 4; i++) await db.bumpWindowedCounter(key, 5, 60_000, now);
        const results = await Promise.all(Array.from({ length: 6 }, () => db.bumpWindowedCounter(key, 5, 60_000, now)));
        assert.strictEqual(results.filter((r) => r === null).length, 1, JSON.stringify(results));
      });

      it('[PDWC3] the sweep removes only the counters whose window ended', async () => {
        const ended = 'pdwc-' + cuid();
        const live = 'pdwc-' + cuid();
        await db.bumpWindowedCounter(ended, 3, 1000, 5_000);
        await db.bumpWindowedCounter(live, 3, 1000, 9_000);
        const { removed } = await db.sweepExpiredWindowedCounters(7_000);
        assert.ok(removed >= 1);
        assert.strictEqual(await db.bumpWindowedCounter(live, 1, 1000, 9_500), 10_000, 'live counter kept (still at 1)');
      });
    });

    describe('reassignInvitationConsumer()', () => {
      it('[PDIC1] must rewrite consumedBy on the invitations of that consumer only, keeping them consumed', async () => {
        const [a, b, free] = ['inv-a-' + cuid(), 'inv-b-' + cuid(), 'inv-f-' + cuid()];
        for (const key of [a, b, free]) await db.createInvitationToken(key, { createdAt: 1, createdBy: 'admin', description: '' });
        assert.strictEqual(await db.claimInvitationToken(a, 'alice', 10), true);
        assert.strictEqual(await db.claimInvitationToken(b, 'bob', 11), true);

        await db.reassignInvitationConsumer('alice', '(deleted)');

        const infoA = await db.getInvitationToken(a);
        assert.strictEqual(infoA.consumedBy, '(deleted)');
        assert.strictEqual(infoA.consumedAt, 10);
        assert.strictEqual((await db.getInvitationToken(b)).consumedBy, 'bob');
        assert.strictEqual((await db.getInvitationToken(free)).consumedBy, undefined);
        assert.strictEqual(await db.claimInvitationToken(a, 'carol', 12), false, 'still consumed');
        for (const key of [a, b, free]) await db.deleteInvitationToken(key);
      });
    });

    describe('setUserCore() / getUserCore()', () => {
      it('must set and retrieve a user-to-core mapping', async () => {
        const username = 'user-' + cuid();
        const coreId = uniqueName('core-', 13);
        await db.setUserCore(username, coreId);

        const result = await db.getUserCore(username);
        assert.strictEqual(result, coreId);
      });

      it('must return null for unknown user', async () => {
        const result = await db.getUserCore('nonexist-' + cuid());
        assert.strictEqual(result, null);
      });

      it('must overwrite existing mapping', async () => {
        const username = 'user-' + cuid();
        await db.setUserCore(username, 'core-a');
        await db.setUserCore(username, 'core-b');

        const result = await db.getUserCore(username);
        assert.strictEqual(result, 'core-b');
      });
    });

    describe('[SUCINE] setUserCoreIfNotExists()', () => {
      it('[SUCINE-1] must claim an absent name and return true', async () => {
        const username = 'user-' + cuid();
        const result = await db.setUserCoreIfNotExists(username, 'core-a');
        assert.strictEqual(result, true);
        assert.strictEqual(await db.getUserCore(username), 'core-a');
      });

      it('[SUCINE-2] must confirm (true) when the row already points at the SAME core', async () => {
        const username = 'user-' + cuid();
        await db.setUserCore(username, 'core-a');
        // Claim-or-confirm: idempotent for retries and pre-existing self-rows.
        const result = await db.setUserCoreIfNotExists(username, 'core-a');
        assert.strictEqual(result, true);
        assert.strictEqual(await db.getUserCore(username), 'core-a');
      });

      it('[SUCINE-3] must reject (false) and NOT overwrite when a DIFFERENT core holds it', async () => {
        const username = 'user-' + cuid();
        await db.setUserCore(username, 'core-a');
        const result = await db.setUserCoreIfNotExists(username, 'core-b');
        assert.strictEqual(result, false);
        assert.strictEqual(await db.getUserCore(username), 'core-a');
      });

      it('[SUCINE-4] concurrent double-claim with different cores: exactly one true', async () => {
        const username = 'user-' + cuid();
        const [a, b] = await Promise.all([
          db.setUserCoreIfNotExists(username, 'core-a'),
          db.setUserCoreIfNotExists(username, 'core-b')
        ]);
        assert.strictEqual((a === true ? 1 : 0) + (b === true ? 1 : 0), 1,
          'exactly one claimant wins');
        const winner = await db.getUserCore(username);
        assert.ok(winner === 'core-a' || winner === 'core-b');
      });
    });

    describe('deleteUserCore()', () => {
      it('must remove the user-to-core mapping', async () => {
        const username = 'user-' + cuid();
        const coreId = uniqueName('core-', 13);
        await db.setUserCore(username, coreId);
        assert.strictEqual(await db.getUserCore(username), coreId);

        await db.deleteUserCore(username);
        assert.strictEqual(await db.getUserCore(username), null);
      });

      it('must be a no-op for unknown user', async () => {
        // Symmetric with deleteUserUniqueField/deleteUserIndexedField: the
        // platform-pii-migrate tool reruns may delete after the row is
        // already gone; a missing row must not throw.
        await db.deleteUserCore('never-existed-' + cuid());
      });
    });

    describe('getAllUserCores()', () => {
      it('must return all user-to-core mappings', async () => {
        const u1 = 'user1-' + cuid();
        const u2 = 'user2-' + cuid();
        await db.setUserCore(u1, 'core-a');
        await db.setUserCore(u2, 'core-b');

        const all = await db.getAllUserCores();
        assert.ok(Array.isArray(all));
        assert.ok(all.length >= 2);
        const u1Entry = all.find(e => e.username === u1);
        assert.ok(u1Entry, 'user1 mapping found');
        assert.strictEqual(u1Entry.coreId, 'core-a');
        const u2Entry = all.find(e => e.username === u2);
        assert.ok(u2Entry, 'user2 mapping found');
        assert.strictEqual(u2Entry.coreId, 'core-b');
      });

      it('must return empty array when no mappings', async () => {
        const all = await db.getAllUserCores();
        assert.ok(Array.isArray(all));
        assert.strictEqual(all.length, 0);
      });
    });

    describe('[XIDP] claimCoreRow() / getCoreRow() / deleteCoreRowIfValue() / getAllCoreRows()', () => {
      const prefix = 'ext-id/';

      it('[XIDP1] must claim an absent key, then confirm (true) for the same core', async () => {
        const key = 'ns-' + cuid() + '/v-' + cuid();
        assert.strictEqual(await db.claimCoreRow(prefix, key, 'core-a'), true);
        assert.strictEqual(await db.claimCoreRow(prefix, key, 'core-a'), true);
        assert.strictEqual(await db.getCoreRow(prefix, key), 'core-a');
      });

      it('[XIDP2] must reject (false) and NOT overwrite when a different core holds the key', async () => {
        const key = 'ns-' + cuid() + '/v-' + cuid();
        await db.claimCoreRow(prefix, key, 'core-a');
        assert.strictEqual(await db.claimCoreRow(prefix, key, 'core-b'), false);
        assert.strictEqual(await db.getCoreRow(prefix, key), 'core-a');
      });

      it('[XIDP3] concurrent claims from two cores: exactly one true', async () => {
        const key = 'ns-' + cuid() + '/v-' + cuid();
        const [a, b] = await Promise.all([
          db.claimCoreRow(prefix, key, 'core-a'),
          db.claimCoreRow(prefix, key, 'core-b')
        ]);
        assert.strictEqual((a === true ? 1 : 0) + (b === true ? 1 : 0), 1, 'exactly one claimant wins');
        const holder = await db.getCoreRow(prefix, key);
        assert.strictEqual(holder, a ? 'core-a' : 'core-b');
      });

      it('[XIDP4] delete only when the row points at the given core', async () => {
        const key = 'ns-' + cuid() + '/v-' + cuid();
        await db.claimCoreRow(prefix, key, 'core-a');
        assert.strictEqual(await db.deleteCoreRowIfValue(prefix, key, 'core-b'), false);
        assert.strictEqual(await db.getCoreRow(prefix, key), 'core-a');
        assert.strictEqual(await db.deleteCoreRowIfValue(prefix, key, 'core-a'), true);
        assert.strictEqual(await db.getCoreRow(prefix, key), null);
        assert.strictEqual(await db.deleteCoreRowIfValue(prefix, key, 'core-a'), false);
      });

      it('[XIDP5] the scan returns only the prefix, keys without it', async () => {
        const k1 = 'ns1/v-' + cuid();
        const k2 = 'ns2/v-' + cuid();
        await db.claimCoreRow(prefix, k1, 'core-a');
        await db.claimCoreRow(prefix, k2, 'core-b');
        await db.claimCoreRow('ext-id-other/', 'x-' + cuid(), 'core-a');
        await db.setUserCore('user-' + cuid(), 'core-a');
        const all = await db.getAllCoreRows(prefix);
        assert.deepStrictEqual(
          all.sort((x, y) => x.key.localeCompare(y.key)),
          [{ key: k1, coreId: 'core-a' }, { key: k2, coreId: 'core-b' }]
        );
      });

      it('[XIDP6] must refuse a prefix holding SQL LIKE wildcards', async () => {
        await assert.rejects(() => db.claimCoreRow('ext_id/', 'k', 'core-a'));
        await assert.rejects(() => db.getAllCoreRows('ext-id%'));
        await assert.rejects(() => db.moveCoreRows('ext_id/', 'core-a', 'core-b'));
      });

      it('[XIDP7] moves only the rows of the prefix that name the source core', async () => {
        const src = 'core-src-' + cuid().slice(-6);
        const dst = 'core-dst-' + cuid().slice(-6);
        const k1 = 'ns-m/v-' + cuid();
        const k2 = 'ns-m/v-' + cuid();
        const other = 'ns-m/v-' + cuid();
        const elsewhere = 'x-' + cuid();
        await db.claimCoreRow(prefix, k1, src);
        await db.claimCoreRow(prefix, k2, src);
        await db.claimCoreRow(prefix, other, 'core-b');
        await db.claimCoreRow('ext-id-other/', elsewhere, src);
        assert.strictEqual(await db.moveCoreRows(prefix, src, dst), 2);
        assert.strictEqual(await db.getCoreRow(prefix, k1), dst);
        assert.strictEqual(await db.getCoreRow(prefix, k2), dst);
        assert.strictEqual(await db.getCoreRow(prefix, other), 'core-b', 'another core untouched');
        assert.strictEqual(await db.getCoreRow('ext-id-other/', elsewhere), src, 'another prefix untouched');
        assert.strictEqual(await db.moveCoreRows(prefix, src, dst), 0, 'nothing left to move');
      });
    });

    describe('setCoreInfo() / getCoreInfo() / getAllCoreInfos()', () => {
      it('must set and retrieve core info', async () => {
        const info = { id: 'core-a', ip: '1.2.3.4', hosting: 'hosting-1', available: true };
        await db.setCoreInfo('core-a', info);

        const result = await db.getCoreInfo('core-a');
        assert.deepStrictEqual(result, info);
      });

      it('must return null for unknown core', async () => {
        const result = await db.getCoreInfo('nonexist-' + cuid());
        assert.strictEqual(result, null);
      });

      it('must overwrite existing core info', async () => {
        const info1 = { id: 'core-x', available: true };
        const info2 = { id: 'core-x', available: false };
        await db.setCoreInfo('core-x', info1);
        await db.setCoreInfo('core-x', info2);

        const result = await db.getCoreInfo('core-x');
        assert.strictEqual(result.available, false);
      });

      it('must return all registered cores', async () => {
        await db.setCoreInfo('core-1', { id: 'core-1', hosting: 'h1', available: true });
        await db.setCoreInfo('core-2', { id: 'core-2', hosting: 'h1', available: false });

        const all = await db.getAllCoreInfos();
        assert.ok(Array.isArray(all));
        assert.ok(all.length >= 2);
        assert.ok(all.find(c => c.id === 'core-1'));
        assert.ok(all.find(c => c.id === 'core-2'));
      });

      it('[PDCI1] deleteCoreInfo() removes that core\'s row only, and is a no-op for an unknown core', async () => {
        assert.strictEqual(typeof db.deleteCoreInfo, 'function', 'the in-tree engines implement deleteCoreInfo');
        await db.setCoreInfo('core-del', { id: 'core-del', ip: '10.0.0.9', available: false });
        await db.setCoreInfo('core-kept', { id: 'core-kept', available: true });
        await db.deleteCoreInfo('core-del');
        assert.strictEqual(await db.getCoreInfo('core-del'), null);
        assert.deepStrictEqual(await db.getCoreInfo('core-kept'), { id: 'core-kept', available: true });
        assert.ok(!(await db.getAllCoreInfos()).some(c => c.id === 'core-del'));
        await db.deleteCoreInfo('nonexist-' + cuid());
      });
    });

    describe('migration methods', () => {
      it('exportAll() must return data from getAllWithPrefix', async () => {
        const u = 'exp-' + cuid();
        await db.setUserIndexedField(u, 'lang', 'it');
        const exported = await db.exportAll();
        assert.ok(Array.isArray(exported));
        assert.ok(exported.length >= 1);
      });

      it('importAll() must import entries', async () => {
        const u = 'imp-' + cuid();
        const email = 'imp-' + cuid() + '@test.com';
        await db.importAll([
          { isUnique: true, username: u, field: 'email', value: email },
          { isUnique: false, username: u, field: 'lang', value: 'ja' }
        ]);

        const uniqueResult = await db.getUsersUniqueField('email', email);
        assert.strictEqual(uniqueResult, u);
        const indexedResult = await db.getUserIndexedField(u, 'lang');
        assert.strictEqual(indexedResult, 'ja');
      });

      it('[PDIM1] importAll() of more rows than one write batch lands every row, unique and indexed', async () => {
        const prefix = 'impb-' + cuid().slice(-8);
        const entries = [];
        for (let i = 0; i < 601; i++) {
          entries.push({ isUnique: true, username: prefix + i, field: 'email', value: prefix + i + '@test.com' });
          entries.push({ isUnique: false, username: prefix + i, field: 'lang', value: 'l' + (i % 7) });
        }
        await db.importAll(entries);
        for (const i of [0, 249, 250, 499, 500, 600]) {
          assert.strictEqual(await db.getUsersUniqueField('email', prefix + i + '@test.com'), prefix + i);
          assert.strictEqual(await db.getUserIndexedField(prefix + i, 'lang'), 'l' + (i % 7));
        }
        const exported = (await db.exportAll()).filter((e) => e.username != null && e.username.startsWith(prefix));
        assert.strictEqual(exported.length, entries.length);
        await db.importAll([]);
      });

      it('clearAll() must remove all data', async () => {
        await db.setUserIndexedField('clr-' + cuid(), 'lang', 'pt');
        await db.clearAll();

        const all = await db.getAllWithPrefix('user');
        assert.strictEqual(all.length, 0);
      });
    });

    describe('setDnsRecord / getDnsRecord / getAllDnsRecords / deleteDnsRecord', () => {
      it('must set and retrieve a DNS record', async () => {
        const subdomain = '_acme-' + cuid();
        const records = { txt: ['token-' + cuid()] };
        await db.setDnsRecord(subdomain, records);

        const stored = await db.getDnsRecord(subdomain);
        assert.deepStrictEqual(stored, records);
      });

      it('must return null for an unknown DNS record', async () => {
        const result = await db.getDnsRecord('missing-' + cuid());
        assert.strictEqual(result, null);
      });

      it('must overwrite an existing DNS record', async () => {
        const subdomain = '_acme-' + cuid();
        await db.setDnsRecord(subdomain, { txt: ['first'] });
        await db.setDnsRecord(subdomain, { txt: ['second'] });
        const stored = await db.getDnsRecord(subdomain);
        assert.deepStrictEqual(stored, { txt: ['second'] });
      });

      it('getAllDnsRecords() must return every persisted record', async () => {
        const sub1 = '_all1-' + cuid();
        const sub2 = '_all2-' + cuid();
        await db.setDnsRecord(sub1, { txt: ['a'] });
        await db.setDnsRecord(sub2, { cname: 'target.example.com' });

        const all = await db.getAllDnsRecords();
        const found1 = all.find(r => r.subdomain === sub1);
        const found2 = all.find(r => r.subdomain === sub2);
        assert.ok(found1, 'subdomain 1 missing from getAllDnsRecords');
        assert.deepStrictEqual(found1.records, { txt: ['a'] });
        assert.ok(found2, 'subdomain 2 missing from getAllDnsRecords');
        assert.deepStrictEqual(found2.records, { cname: 'target.example.com' });
      });

      it('deleteDnsRecord() must remove the record', async () => {
        const subdomain = '_del-' + cuid();
        await db.setDnsRecord(subdomain, { txt: ['gone'] });
        await db.deleteDnsRecord(subdomain);
        const stored = await db.getDnsRecord(subdomain);
        assert.strictEqual(stored, null);
      });

      it('setDnsRecord must not interfere with user-unique keys (namespace isolation)', async () => {
        const subdomain = '_iso-' + cuid();
        const email = 'iso-' + cuid() + '@test.com';
        await db.setUserUniqueField('u-' + cuid(), 'email', email);
        await db.setDnsRecord(subdomain, { txt: ['x'] });

        const dns = await db.getDnsRecord(subdomain);
        assert.deepStrictEqual(dns, { txt: ['x'] });
        const userEmail = await db.getUsersUniqueField('email', email);
        assert.ok(userEmail);
      });

      it('[DNSBK1] the rows go through a platform backup and back: "@" included, the ACME challenges left out, a live row kept', async () => {
        const { exportDnsRecordRows, importDnsRecordRows } = require('platform/src/dnsRecordRows.ts');
        const name = 'bk-' + cuid().toLowerCase();
        const apex = { mx: [{ priority: 10, exchange: 'mail.example.net' }], updatedAt: 1000 };
        await db.setDnsRecord('@', apex);
        await db.setDnsRecord(name, { a: ['192.0.2.30'] });
        await db.setDnsRecord('_acme-challenge', { txt: ['order'] });
        await db.setDnsRecord('_acme-challenge.' + name, { txt: ['order'] });
        await db.setUserUniqueField('u-' + cuid(), 'email', 'dnsbk-' + cuid() + '@test.com');

        const rows = await exportDnsRecordRows(db);
        assert.deepStrictEqual(rows.map((r) => r.key).sort(), ['dns-record/@', 'dns-record/' + name]);

        // A store rebuilt without them, where another value of the name was written since.
        await db.deleteAll();
        await db.setDnsRecord(name, { a: ['192.0.2.31'] });
        const first = await importDnsRecordRows(db, rows, { now: () => 2000 });
        assert.deepStrictEqual(first.written, ['@']);
        assert.deepStrictEqual(first.differing, [name]);
        assert.deepStrictEqual(await db.getDnsRecord('@'), { mx: apex.mx, updatedAt: 2000 });
        assert.deepStrictEqual(await db.getDnsRecord(name), { a: ['192.0.2.31'] }, 'the live row kept');
        assert.strictEqual(await db.getDnsRecord('_acme-challenge'), null);

        await db.deleteDnsRecord(name);
        const second = await importDnsRecordRows(db, rows, { now: () => 3000 });
        assert.deepStrictEqual(second.written, [name]);
        assert.strictEqual(second.kept, 1, '"@" present with the same records');
        assert.deepStrictEqual(await db.getDnsRecord(name), { a: ['192.0.2.30'] });
        assert.strictEqual((await db.getDnsRecord('@')).updatedAt, 2000, 'a kept "@" is not written again');
      });
    });

    describe('setAcmeAccount / getAcmeAccount', () => {
      it('must persist and retrieve a singleton ACME account', async () => {
        const account = {
          accountKey: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
          accountUrl: 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/123456',
          email: 'ops-' + cuid() + '@example.com'
        };
        await db.setAcmeAccount(account);
        const stored = await db.getAcmeAccount();
        assert.deepStrictEqual(stored, account);
      });

      it('must overwrite an existing ACME account on re-set', async () => {
        await db.setAcmeAccount({ accountKey: 'k1', accountUrl: 'u1', email: 'a@x.com' });
        await db.setAcmeAccount({ accountKey: 'k2', accountUrl: 'u2', email: 'b@x.com' });
        const stored = await db.getAcmeAccount();
        assert.strictEqual(stored.accountKey, 'k2');
        assert.strictEqual(stored.email, 'b@x.com');
      });
    });

    describe('setCertificate / getCertificate / listCertificates / deleteCertificate', () => {
      function makeCert (issuedAt, expiresAt) {
        return {
          certPem: '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----',
          chainPem: '-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----',
          keyPem: '-----BEGIN PRIVATE KEY-----\nCCC\n-----END PRIVATE KEY-----',
          issuedAt,
          expiresAt
        };
      }

      it('must persist and retrieve a certificate by hostname', async () => {
        const host = 'host-' + cuid() + '.example.com';
        const cert = makeCert(1000, 2000);
        await db.setCertificate(host, cert);
        const stored = await db.getCertificate(host);
        assert.deepStrictEqual(stored, cert);
      });

      it('must return null for an unknown hostname', async () => {
        const result = await db.getCertificate('unknown-' + cuid());
        assert.strictEqual(result, null);
      });

      it('must overwrite an existing certificate (renewal)', async () => {
        const host = 'renew-' + cuid() + '.example.com';
        await db.setCertificate(host, makeCert(1000, 2000));
        await db.setCertificate(host, makeCert(3000, 4000));
        const stored = await db.getCertificate(host);
        assert.strictEqual(stored.issuedAt, 3000);
        assert.strictEqual(stored.expiresAt, 4000);
      });

      it('supports wildcard hostnames as literal keys', async () => {
        const host = '*.wildcard-' + cuid() + '.example.com';
        await db.setCertificate(host, makeCert(1000, 2000));
        const stored = await db.getCertificate(host);
        assert.ok(stored);
        assert.strictEqual(stored.issuedAt, 1000);
      });

      it('listCertificates() returns metadata without PEM bodies', async () => {
        const host1 = 'list1-' + cuid() + '.example.com';
        const host2 = 'list2-' + cuid() + '.example.com';
        await db.setCertificate(host1, makeCert(100, 200));
        await db.setCertificate(host2, makeCert(300, 400));

        const all = await db.listCertificates();
        const found1 = all.find(r => r.hostname === host1);
        const found2 = all.find(r => r.hostname === host2);
        assert.ok(found1, host1 + ' missing from listCertificates');
        assert.ok(found2, host2 + ' missing from listCertificates');
        assert.deepStrictEqual(found1, { hostname: host1, issuedAt: 100, expiresAt: 200 });
        assert.deepStrictEqual(found2, { hostname: host2, issuedAt: 300, expiresAt: 400 });
        // No PEM body leaking through
        assert.strictEqual(found1.certPem, undefined);
        assert.strictEqual(found1.keyPem, undefined);
      });

      it('deleteCertificate() removes the record', async () => {
        const host = 'del-' + cuid() + '.example.com';
        await db.setCertificate(host, makeCert(1000, 2000));
        await db.deleteCertificate(host);
        const stored = await db.getCertificate(host);
        assert.strictEqual(stored, null);
      });

      it('cert namespace does not collide with dns-record or user-unique keys', async () => {
        const host = 'iso-' + cuid() + '.example.com';
        const sub = '_iso-' + cuid();
        const email = 'iso-' + cuid() + '@example.com';
        await db.setCertificate(host, makeCert(1000, 2000));
        await db.setDnsRecord(sub, { txt: ['x'] });
        await db.setUserUniqueField('u-' + cuid(), 'email', email);

        assert.ok(await db.getCertificate(host));
        assert.ok(await db.getDnsRecord(sub));
        assert.ok(await db.getUsersUniqueField('email', email));
      });
    });

    describe('setObservabilityValue / getObservabilityValue / getAllObservabilityValues / deleteObservabilityValue', () => {
      it('must persist and retrieve a value by key', async () => {
        const key = 'enabled-' + cuid();
        await db.setObservabilityValue(key, 'true');
        const stored = await db.getObservabilityValue(key);
        assert.strictEqual(stored, 'true');
      });

      it('must return null for an unknown key', async () => {
        const result = await db.getObservabilityValue('unknown-' + cuid());
        assert.strictEqual(result, null);
      });

      it('must overwrite an existing value (rotation)', async () => {
        const key = 'license-' + cuid();
        await db.setObservabilityValue(key, 'old-key');
        await db.setObservabilityValue(key, 'new-key');
        const stored = await db.getObservabilityValue(key);
        assert.strictEqual(stored, 'new-key');
      });

      it('getAllObservabilityValues() returns every row stripped of the prefix', async () => {
        const suffix = cuid();
        const k1 = 'bulk1-' + suffix;
        const k2 = 'bulk2-' + suffix;
        await db.setObservabilityValue(k1, 'v1');
        await db.setObservabilityValue(k2, 'v2');
        const all = await db.getAllObservabilityValues();
        const f1 = all.find(r => r.key === k1);
        const f2 = all.find(r => r.key === k2);
        assert.ok(f1, k1 + ' missing');
        assert.ok(f2, k2 + ' missing');
        assert.strictEqual(f1.value, 'v1');
        assert.strictEqual(f2.value, 'v2');
      });

      it('deleteObservabilityValue() removes the row', async () => {
        const key = 'del-' + cuid();
        await db.setObservabilityValue(key, 'x');
        await db.deleteObservabilityValue(key);
        const stored = await db.getObservabilityValue(key);
        assert.strictEqual(stored, null);
      });

      it('observability namespace does not collide with dns-record or user-core keys', async () => {
        const suffix = cuid();
        const obsKey = 'nocoll-' + suffix;
        const obsValue = 'obs-value-' + suffix;
        await db.setObservabilityValue(obsKey, obsValue);
        await db.setDnsRecord('_nocoll-' + suffix, { txt: ['x'] });
        await db.setUserCore('nocoll-' + suffix, 'core-a');

        assert.strictEqual(await db.getObservabilityValue(obsKey), obsValue);
        assert.ok(await db.getDnsRecord('_nocoll-' + suffix));
        assert.strictEqual(await db.getUserCore('nocoll-' + suffix), 'core-a');
      });
    });

    describe('[PDBMT] setMailTemplate / getMailTemplate / getAllMailTemplates / deleteMailTemplate', () => {
      it('[MT01] must persist and retrieve a {type, lang, part} triple', async () => {
        const t = 'welcome-' + cuid();
        await db.setMailTemplate(t, 'en', 'subject', '| Welcome');
        await db.setMailTemplate(t, 'en', 'html', 'p Hello #{username}.');
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'subject'), '| Welcome');
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'html'), 'p Hello #{username}.');
      });

      it('[MT02] must return null for absent rows', async () => {
        const t = 'missing-' + cuid();
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'subject'), null);
      });

      it('[MT03] must overwrite existing values (edit path)', async () => {
        const t = 'rewrite-' + cuid();
        await db.setMailTemplate(t, 'fr', 'html', 'p Bonjour');
        await db.setMailTemplate(t, 'fr', 'html', 'p Salut');
        assert.strictEqual(await db.getMailTemplate(t, 'fr', 'html'), 'p Salut');
      });

      it('[MT04] getAllMailTemplates() returns rows decoded to {type, lang, part, pug}', async () => {
        const t = 'bulk-' + cuid();
        await db.setMailTemplate(t, 'en', 'subject', 'S-en');
        await db.setMailTemplate(t, 'en', 'html', 'H-en');
        await db.setMailTemplate(t, 'fr', 'subject', 'S-fr');

        const all = await db.getAllMailTemplates();
        const mine = all.filter(r => r.type === t);
        assert.strictEqual(mine.length, 3);
        const byKey = new Map(mine.map(r => [r.lang + '/' + r.part, r.pug]));
        assert.strictEqual(byKey.get('en/subject'), 'S-en');
        assert.strictEqual(byKey.get('en/html'), 'H-en');
        assert.strictEqual(byKey.get('fr/subject'), 'S-fr');
      });

      it('[MT05] deleteMailTemplate(type, lang, part) removes only that row', async () => {
        const t = 'del-one-' + cuid();
        await db.setMailTemplate(t, 'en', 'subject', 'S');
        await db.setMailTemplate(t, 'en', 'html', 'H');
        await db.deleteMailTemplate(t, 'en', 'subject');
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'subject'), null);
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'html'), 'H');
      });

      it('[MT06] deleteMailTemplate(type, lang) with no part wipes both html + subject for that lang only', async () => {
        const t = 'del-lang-' + cuid();
        await db.setMailTemplate(t, 'en', 'subject', 'S-en');
        await db.setMailTemplate(t, 'en', 'html', 'H-en');
        await db.setMailTemplate(t, 'fr', 'subject', 'S-fr');
        await db.setMailTemplate(t, 'fr', 'html', 'H-fr');

        await db.deleteMailTemplate(t, 'en');
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'subject'), null);
        assert.strictEqual(await db.getMailTemplate(t, 'en', 'html'), null);
        assert.strictEqual(await db.getMailTemplate(t, 'fr', 'subject'), 'S-fr');
        assert.strictEqual(await db.getMailTemplate(t, 'fr', 'html'), 'H-fr');
      });

      it('[MT07] mail-template namespace is isolated from dns-record, user-core, observability', async () => {
        const suffix = cuid();
        const type = 'iso-' + suffix;
        await db.setMailTemplate(type, 'en', 'subject', 'mail-value');
        await db.setDnsRecord('_iso-' + suffix, { txt: ['x'] });
        await db.setUserCore('iso-' + suffix, 'core-a');
        await db.setObservabilityValue('iso-' + suffix, 'obs-value');

        assert.strictEqual(await db.getMailTemplate(type, 'en', 'subject'), 'mail-value');
        assert.ok(await db.getDnsRecord('_iso-' + suffix));
        assert.strictEqual(await db.getUserCore('iso-' + suffix), 'core-a');
        assert.strictEqual(await db.getObservabilityValue('iso-' + suffix), 'obs-value');
      });
    });

    // A prefix scan matches its prefix exactly: `_` and `%` are characters, not
    // LIKE wildcards, and letters keep their case (SQLite's LIKE ignores the
    // case of ASCII letters, PostgreSQL's does not).
    describe('[KPFX] prefix scans match the exact, case-sensitive prefix', () => {
      it('[KPFX1] getAllWithPrefix reads `_` as a character and keeps the case', async () => {
        await db.setUserUniqueField('kpfx-u1', 'a_b', 'v1');
        await db.setUserUniqueField('kpfx-u2', 'aXb', 'v2');
        await db.setUserUniqueField('kpfx-u3', 'A_B', 'v3');
        const found = (await db.getAllWithPrefix('user-unique/a_b/')).map((e) => [e.field, e.username, e.value]);
        assert.deepStrictEqual(found, [['a_b', 'kpfx-u1', 'v1']]);
      });

      it('[KPFX2] deleteMailTemplate without a part deletes the exact type and lang only', async () => {
        for (const type of ['a_b', 'aXb', 'A_B', 'ab']) await db.setMailTemplate(type, 'en', 'html', 'p ' + type);
        await db.setMailTemplate('a_b', 'EN', 'html', 'p upper lang');
        await db.deleteMailTemplate('a_b', 'en');
        await db.deleteMailTemplate('a%', 'en');
        const left = (await db.getAllMailTemplates()).map((t) => t.type + '/' + t.lang).sort();
        assert.deepStrictEqual(left, ['A_B/en', 'aXb/en', 'a_b/EN', 'ab/en']);
      });

      it('[KPFX3] the key-value and core-row prefix scans keep the case', async () => {
        await db.setPlatformKv('kpfx/1', 'lower');
        await db.setPlatformKv('KPFX/2', 'upper');
        assert.deepStrictEqual(await db.listPlatformKvKeys('kpfx/'), ['kpfx/1']);
        assert.deepStrictEqual(await db.listPlatformKvEntries('kpfx/'), [{ key: 'kpfx/1', value: 'lower' }]);

        await db.claimCoreRow('kpfx-rows/', 'a', 'core-a');
        await db.claimCoreRow('KPFX-ROWS/', 'b', 'core-a');
        assert.deepStrictEqual(await db.getAllCoreRows('kpfx-rows/'), [{ key: 'a', coreId: 'core-a' }]);
        assert.strictEqual(await db.moveCoreRows('kpfx-rows/', 'core-a', 'core-b'), 1);
        assert.strictEqual(await db.getCoreRow('KPFX-ROWS/', 'b'), 'core-a', 'the row of the other case is not moved');

        const past = Date.now() - 1000;
        await db.setAccessState('kpfx-st/1', 'lower', past);
        await db.setAccessState('KPFX-ST/2', 'upper', past);
        assert.deepStrictEqual(await db.listExpiredAccessStates('kpfx-st/'), [{ key: 'kpfx-st/1', value: 'lower' }]);
      });

      it('[KPFX4] a prefix ending in a character outside ASCII keeps every key that starts with it', async () => {
        for (const key of ['kpfx/é', 'kpfx/é1', 'kpfx/é\u{1F600}', 'kpfx/ê', 'kpfx/e']) await db.setPlatformKv(key, 'x');
        assert.deepStrictEqual((await db.listPlatformKvKeys('kpfx/é')).sort(), ['kpfx/é', 'kpfx/é1', 'kpfx/é\u{1F600}']);
      });

      it('[KPFX5] the scans of a fixed namespace leave out keys of that namespace in another case', async () => {
        const json = JSON.stringify({ id: 'kpfx5', issuedAt: 1, expiresAt: 2, windowEndsAt: 0 });
        for (const ns of ['USER-CORE/', 'CORE-INFO/', 'INVITATION/', 'DNS-RECORD/', 'TLS-CERT/', 'OBSERVABILITY/', 'ACCESS-STATE/', 'COUNTER/']) {
          await db.setPlatformKv(ns + 'kpfx5', json);
        }
        await db.setPlatformKv('MAIL-TEMPLATE/kpfx5/en/html', 'p upper');
        await db.setPlatformKv('USER-UNIQUE/email/kpfx5@x.y', 'kpfx5');
        await db.setPlatformKv('USER-INDEXED/language/kpfx5', 'en');
        assert.deepStrictEqual(await db.getAllUserCores(), []);
        assert.deepStrictEqual(await db.getAllCoreInfos(), []);
        assert.deepStrictEqual(await db.getAllInvitationTokens(), []);
        assert.deepStrictEqual(await db.getAllDnsRecords(), []);
        assert.deepStrictEqual(await db.listCertificates(), []);
        assert.deepStrictEqual(await db.getAllObservabilityValues(), []);
        assert.deepStrictEqual(await db.getAllMailTemplates(), []);
        assert.deepStrictEqual(await db.getAllForUser('kpfx5'), []);
        await db.sweepExpiredWindowedCounters(Date.now());
        await db.sweepExpiredAccessStates(Date.now() + 1000);
        assert.strictEqual(await db.getPlatformKv('COUNTER/kpfx5'), json, 'a counter of another case is not swept');
        assert.strictEqual(await db.getPlatformKv('ACCESS-STATE/kpfx5'), json, 'an access state of another case is not swept');
      });
    });

    describe('[ACCESSSTATE] setAccessState / setAccessStateIfAbsent / getAccessState / deleteAccessState / sweepExpiredAccessStates', () => {
      const future = () => Date.now() + 60_000;
      const past = () => Date.now() - 1_000;

      it('[AS01] set + get round-trips the value with expiresAt', async () => {
        const key = 'k-' + cuid();
        const value = { status: 'NEED_SIGNIN', requestingAppId: 'app' };
        const expiresAt = future();
        await db.setAccessState(key, value, expiresAt);
        const got = await db.getAccessState(key);
        assert.deepStrictEqual(got.value, value);
        assert.strictEqual(got.expiresAt, expiresAt);
      });

      it('[AS02] get returns null for an unknown key', async () => {
        assert.strictEqual(await db.getAccessState('missing-' + cuid()), null);
      });

      it('[AS03] set replaces an existing value (idempotent upsert)', async () => {
        const key = 'k-' + cuid();
        const exp = future();
        await db.setAccessState(key, { v: 1 }, exp);
        await db.setAccessState(key, { v: 2 }, exp);
        const got = await db.getAccessState(key);
        assert.deepStrictEqual(got.value, { v: 2 });
      });

      it('[AS04] get on an expired row returns null and deletes the row', async () => {
        const key = 'k-' + cuid();
        await db.setAccessState(key, { v: 1 }, past());
        assert.strictEqual(await db.getAccessState(key), null);
        // Subsequent get still null — row was eagerly removed.
        assert.strictEqual(await db.getAccessState(key), null);
      });

      it('[AS05] delete is idempotent on missing keys', async () => {
        await db.deleteAccessState('missing-' + cuid()); // must not throw
      });

      it('[AS06] delete removes the row', async () => {
        const key = 'k-' + cuid();
        await db.setAccessState(key, { v: 1 }, future());
        await db.deleteAccessState(key);
        assert.strictEqual(await db.getAccessState(key), null);
      });

      it('[AS09] consume returns the value AND deletes it (single-use)', async () => {
        const key = 'k-' + cuid();
        const value = { status: 'NEED_SIGNIN' };
        const expiresAt = future();
        await db.setAccessState(key, value, expiresAt);
        const got = await db.consumeAccessState(key);
        assert.deepStrictEqual(got.value, value);
        assert.strictEqual(got.expiresAt, expiresAt);
        // Consumed — the row is gone.
        assert.strictEqual(await db.getAccessState(key), null);
        assert.strictEqual(await db.consumeAccessState(key), null);
      });

      it('[AS10] consume returns null for an unknown or expired key', async () => {
        assert.strictEqual(await db.consumeAccessState('missing-' + cuid()), null);
        const key = 'k-' + cuid();
        await db.setAccessState(key, { v: 1 }, past());
        assert.strictEqual(await db.consumeAccessState(key), null);
      });

      it('[AS11] concurrent consume of one key: EXACTLY ONE winner (atomic single-use)', async () => {
        // The security-critical guarantee: OAuth codes / refresh tokens are
        // single-use. Two concurrent /token submissions of one code must not
        // both mint a chain. Fire N consumes at once; exactly one gets the row.
        const key = 'k-' + cuid();
        const value = { code: 'the-one' };
        await db.setAccessState(key, value, future());
        const N = 8;
        const results = await Promise.all(
          Array.from({ length: N }, () => db.consumeAccessState(key))
        );
        const winners = results.filter((r) => r != null);
        assert.strictEqual(winners.length, 1, 'exactly one concurrent consumer wins');
        assert.deepStrictEqual(winners[0].value, value);
        assert.strictEqual(await db.getAccessState(key), null);
      });

      it('[AS12] setIfAbsent installs on a missing key and returns true', async () => {
        const key = 'k-' + cuid();
        const value = { jti: 'first' };
        const expiresAt = future();
        assert.strictEqual(await db.setAccessStateIfAbsent(key, value, expiresAt), true);
        const got = await db.getAccessState(key);
        assert.deepStrictEqual(got.value, value);
        assert.strictEqual(got.expiresAt, expiresAt);
      });

      it('[AS13] setIfAbsent returns false on a live key and leaves the value untouched', async () => {
        const key = 'k-' + cuid();
        await db.setAccessState(key, { v: 1 }, future());
        assert.strictEqual(await db.setAccessStateIfAbsent(key, { v: 2 }, future()), false);
        assert.deepStrictEqual((await db.getAccessState(key)).value, { v: 1 });
      });

      it('[AS14] setIfAbsent reclaims an expired row and returns true', async () => {
        const key = 'k-' + cuid();
        await db.setAccessState(key, { v: 1 }, past());
        assert.strictEqual(await db.setAccessStateIfAbsent(key, { v: 2 }, future()), true);
        assert.deepStrictEqual((await db.getAccessState(key)).value, { v: 2 });
      });

      it('[AS15] concurrent setIfAbsent of one key: EXACTLY ONE winner (atomic first-writer-wins)', async () => {
        // The security-critical guarantee for replay markers: two identical
        // single-use proofs submitted at once must not both pass. Fire N
        // set-if-absent calls at once; exactly one reports true.
        const key = 'k-' + cuid();
        const N = 8;
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) => db.setAccessStateIfAbsent(key, { i }, future()))
        );
        const winners = results.filter((r) => r === true);
        assert.strictEqual(winners.length, 1, 'exactly one concurrent caller wins');
        assert.ok((await db.getAccessState(key)) != null);
      });

      it('[AS18] a consumed key can be re-installed with setIfAbsent under the SAME key', async () => {
        // Backs the consume-then-reinstall pattern used by attempt counters:
        // a consumer that decrements a budget must be able to put the row
        // back atomically, and a racer that consumed nothing must lose. This
        // is not implied by [AS09] + [AS12]: those use fresh keys, so an
        // engine leaving a tombstone behind on consume would keep both green
        // while breaking key reuse.
        const key = 'k-' + cuid();
        await db.setAccessState(key, { attempts: 0 }, future());
        const consumed = await db.consumeAccessState(key);
        assert.deepStrictEqual(consumed.value, { attempts: 0 });
        // The key is gone, so a first-writer-wins install succeeds ...
        assert.strictEqual(await db.setAccessStateIfAbsent(key, { attempts: 1 }, future()), true);
        // ... and a second install is refused while the re-installed row is live.
        assert.strictEqual(await db.setAccessStateIfAbsent(key, { attempts: 2 }, future()), false);
        assert.deepStrictEqual((await db.getAccessState(key)).value, { attempts: 1 });
      });

      it('[AS19] deleteIfValue / extendIfValue change the entry of that holder only', async () => {
        const key = 'k-' + cuid();
        const until = future();
        assert.strictEqual(await db.deleteAccessStateIfValue(key, 'me'), false, 'no entry');
        assert.strictEqual(await db.extendAccessStateIfValue(key, 'me', until), false, 'no entry');
        assert.strictEqual(await db.getAccessState(key), null, 'none made');
        await db.setAccessStateIfAbsent(key, 'me', until);
        assert.strictEqual(await db.deleteAccessStateIfValue(key, 'other'), false);
        assert.strictEqual(await db.extendAccessStateIfValue(key, 'other', until + 5000), false);
        assert.deepStrictEqual(await db.getAccessState(key), { value: 'me', expiresAt: until });
        assert.strictEqual(await db.extendAccessStateIfValue(key, 'me', until + 5000), true);
        assert.deepStrictEqual(await db.getAccessState(key), { value: 'me', expiresAt: until + 5000 });
        assert.strictEqual(await db.deleteAccessStateIfValue(key, 'me'), true);
        assert.strictEqual(await db.getAccessState(key), null);
        // An entry that is not a string (another use of the store) is nobody's lock.
        for (const value of [1, { v: 'me' }, null]) {
          await db.setAccessState(key, value, until);
          assert.strictEqual(await db.deleteAccessStateIfValue(key, 'me'), false);
        }
      });

      it('[AS20] the holder of an expired entry that was taken over changes nothing of the next one', async () => {
        const key = 'k-' + cuid();
        await db.setAccessStateIfAbsent(key, 'first', past());
        assert.strictEqual(await db.setAccessStateIfAbsent(key, 'next', future()), true, 'the expired entry is taken over');
        assert.strictEqual(await db.extendAccessStateIfValue(key, 'first', future()), false);
        assert.strictEqual(await db.deleteAccessStateIfValue(key, 'first'), false);
        assert.strictEqual((await db.getAccessState(key)).value, 'next');
      });

      it('[AS07] sweepExpiredAccessStates removes only expired rows and reports count', async () => {
        const live1 = 'live1-' + cuid();
        const live2 = 'live2-' + cuid();
        const dead1 = 'dead1-' + cuid();
        const dead2 = 'dead2-' + cuid();
        await db.setAccessState(live1, { v: 1 }, future());
        await db.setAccessState(live2, { v: 2 }, future());
        await db.setAccessState(dead1, { v: 3 }, past());
        await db.setAccessState(dead2, { v: 4 }, past());
        const { removed } = await db.sweepExpiredAccessStates();
        assert.ok(removed >= 2, 'at least the two expired rows were removed (got ' + removed + ')');
        assert.ok((await db.getAccessState(live1)).value.v === 1);
        assert.ok((await db.getAccessState(live2)).value.v === 2);
        assert.strictEqual(await db.getAccessState(dead1), null);
        assert.strictEqual(await db.getAccessState(dead2), null);
      });

      it('[AS08] access-state namespace is isolated from dns-record / user-core / observability', async () => {
        const suffix = cuid();
        const stateKey = 'iso-' + suffix;
        await db.setAccessState(stateKey, { v: 1 }, future());
        await db.setDnsRecord('_iso-' + suffix, { txt: ['x'] });
        await db.setUserCore('iso-' + suffix, 'core-a');
        await db.setObservabilityValue('iso-' + suffix, 'obs-value');

        assert.deepStrictEqual((await db.getAccessState(stateKey)).value, { v: 1 });
        assert.ok(await db.getDnsRecord('_iso-' + suffix));
        assert.strictEqual(await db.getUserCore('iso-' + suffix), 'core-a');
        assert.strictEqual(await db.getObservabilityValue('iso-' + suffix), 'obs-value');
      });

      it('[AS16] listExpiredAccessStates returns only expired rows under the prefix, with caller-facing key + parsed value', async () => {
        const ns = 'oauth-code-' + cuid() + '/';
        const otherNs = 'oauth-refresh-' + cuid() + '/';
        const expired1 = ns + 'e1';
        const expired2 = ns + 'e2';
        const live = ns + 'live';
        const expiredOther = otherNs + 'e';
        await db.setAccessState(expired1, { accessId: 'a1', accessToken: 't1', apiEndpoint: 'https://e1/' }, past());
        await db.setAccessState(expired2, { accessId: 'a2', accessToken: 't2', apiEndpoint: 'https://e2/' }, past());
        await db.setAccessState(live, { accessId: 'a3' }, future());
        await db.setAccessState(expiredOther, { accessId: 'a4' }, past());

        const rows = await db.listExpiredAccessStates(ns);
        const byKey = new Map(rows.map((r) => [r.key, r.value]));
        // Only the two expired rows under `ns` — the live one and the other
        // prefix are excluded.
        assert.ok(byKey.has(expired1), 'expired1 present');
        assert.ok(byKey.has(expired2), 'expired2 present');
        assert.ok(!byKey.has(live), 'live row excluded');
        assert.ok(!byKey.has(expiredOther), 'other-prefix row excluded');
        // The caller sees the same key it wrote (no internal namespace prefix)
        // and the parsed payload.
        assert.deepStrictEqual(byKey.get(expired1), { accessId: 'a1', accessToken: 't1', apiEndpoint: 'https://e1/' });
      });

      it('[AS17] listExpiredAccessStates is non-destructive and rejects bad prefixes', async () => {
        const ns = 'oauth-code-' + cuid() + '/';
        const expired = ns + 'e';
        await db.setAccessState(expired, { accessId: 'a' }, past());
        // Non-destructive: listing does NOT remove the row (the sweep owns
        // removal); a second call still returns it.
        assert.strictEqual((await db.listExpiredAccessStates(ns)).length, 1);
        assert.strictEqual((await db.listExpiredAccessStates(ns)).length, 1);
        // Guards: empty prefix + SQL LIKE wildcards are rejected.
        await assert.rejects(() => db.listExpiredAccessStates(''), /non-empty/);
        await assert.rejects(() => db.listExpiredAccessStates('foo%'), /wildcard/);
        await assert.rejects(() => db.listExpiredAccessStates('foo_'), /wildcard/);
      });
    });

    describe('[PLKV] setPlatformKv / getPlatformKv / deletePlatformKv / listPlatformKvKeys', () => {
      it('[PLKV01] set + get round-trips a string value', async () => {
        const key = 'kv-' + cuid();
        await db.setPlatformKv(key, 'hello');
        assert.strictEqual(await db.getPlatformKv(key), 'hello');
      });

      it('[PLKV02] get on unknown key returns null', async () => {
        assert.strictEqual(await db.getPlatformKv('missing-' + cuid()), null);
      });

      it('[PLKV03] set replaces an existing value (idempotent upsert)', async () => {
        const key = 'kv-' + cuid();
        await db.setPlatformKv(key, 'v1');
        await db.setPlatformKv(key, 'v2');
        assert.strictEqual(await db.getPlatformKv(key), 'v2');
      });

      it('[PLKV04] delete is idempotent on missing keys', async () => {
        await db.deletePlatformKv('missing-' + cuid()); // no throw
      });

      it('[PLKV05] delete removes the row', async () => {
        const key = 'kv-' + cuid();
        await db.setPlatformKv(key, 'x');
        await db.deletePlatformKv(key);
        assert.strictEqual(await db.getPlatformKv(key), null);
      });

      it('[PLKV06] listPlatformKvKeys returns matching keys (no prefix stripping)', async () => {
        const ns = 'plkv-list-' + cuid() + '/';
        const a = ns + 'alpha';
        const b = ns + 'beta';
        await db.setPlatformKv(a, '1');
        await db.setPlatformKv(b, '2');
        const keys = await db.listPlatformKvKeys(ns);
        assert.ok(keys.includes(a));
        assert.ok(keys.includes(b));
      });

      it('[PLKV07] listPlatformKvKeys rejects SQL LIKE wildcards in prefix', async () => {
        await assert.rejects(() => db.listPlatformKvKeys('foo%'), /wildcard/);
        await assert.rejects(() => db.listPlatformKvKeys('foo_'), /wildcard/);
      });

      it('[PLKV08] listPlatformKvKeys rejects empty prefix', async () => {
        await assert.rejects(() => db.listPlatformKvKeys(''));
      });

      it('[PLKV10] listPlatformKvEntries returns the keys and values of the prefix only', async () => {
        const ns = 'plkv-entries-' + cuid() + '/';
        await db.setPlatformKv(ns + 'alpha', '1');
        await db.setPlatformKv(ns + 'beta', '{"b":2}');
        await db.setPlatformKv('other-' + cuid(), 'x');
        const entries = (await db.listPlatformKvEntries(ns)).sort((a, b) => a.key.localeCompare(b.key));
        assert.deepStrictEqual(entries, [{ key: ns + 'alpha', value: '1' }, { key: ns + 'beta', value: '{"b":2}' }]);
      });

      it('[PLKV11] listPlatformKvEntries rejects SQL LIKE wildcards and an empty prefix', async () => {
        await assert.rejects(() => db.listPlatformKvEntries('foo%'), /wildcard/);
        await assert.rejects(() => db.listPlatformKvEntries('foo_'), /wildcard/);
        await assert.rejects(() => db.listPlatformKvEntries(''));
      });

      it('[PLKV12] listAllPlatformKvEntries returns every row of every family as stored', async () => {
        const suffix = cuid();
        await db.setPlatformKv('plkv-all/' + suffix, '{"a" : 1}');
        await db.setPlatformKv('plkv-lone-' + suffix, 'x');
        await db.setUserCore('plkv-user-' + suffix, 'core-a');
        await db.claimCoreRow('plkv-rows/', suffix, 'core-b');
        await db.setAccessState('plkv-as/' + suffix, { v: 1 }, 1000);
        const all = await db.listAllPlatformKvEntries();
        const byKey = new Map(all.map((r) => [r.key, r.value]));
        assert.strictEqual(byKey.get('plkv-all/' + suffix), '{"a" : 1}');
        assert.strictEqual(byKey.get('plkv-lone-' + suffix), 'x');
        assert.strictEqual(byKey.get('user-core/plkv-user-' + suffix), 'core-a');
        assert.strictEqual(byKey.get('plkv-rows/' + suffix), 'core-b');
        assert.deepStrictEqual(JSON.parse(byKey.get('access-state/plkv-as/' + suffix)), { value: { v: 1 }, expiresAt: 1000 });
      });

      it('[PLKV13] setPlatformKvIfAbsent writes a missing key only; of concurrent writers exactly one wins', async () => {
        const key = 'plkv-ifabsent/' + cuid();
        assert.strictEqual(await db.setPlatformKvIfAbsent(key, 'first'), true);
        assert.strictEqual(await db.setPlatformKvIfAbsent(key, 'second'), false);
        assert.strictEqual(await db.getPlatformKv(key), 'first');
        const raced = 'plkv-ifabsent/' + cuid();
        const values = ['a', 'b', 'c', 'd', 'e'];
        const results = await Promise.all(values.map((v) => db.setPlatformKvIfAbsent(raced, v)));
        assert.strictEqual(results.filter(Boolean).length, 1);
        assert.strictEqual(await db.getPlatformKv(raced), values[results.indexOf(true)]);
      });

      it('[PLKV14] replacePlatformKvIfValue changes or deletes a row only when it holds the expected value; of concurrent writers exactly one wins', async () => {
        const key = 'plkv-cas/' + cuid();
        assert.strictEqual(await db.replacePlatformKvIfValue(key, 'x', 'y'), false, 'no row');
        assert.strictEqual(await db.getPlatformKv(key), null, 'nothing inserted');
        await db.setPlatformKv(key, 'v1');
        assert.strictEqual(await db.replacePlatformKvIfValue(key, 'stale', 'v2'), false);
        assert.strictEqual(await db.getPlatformKv(key), 'v1');
        assert.strictEqual(await db.replacePlatformKvIfValue(key, 'v1', 'v2'), true);
        assert.strictEqual(await db.getPlatformKv(key), 'v2');
        const values = ['a', 'b', 'c', 'd', 'e'];
        const results = await Promise.all(values.map((v) => db.replacePlatformKvIfValue(key, 'v2', v)));
        assert.strictEqual(results.filter(Boolean).length, 1);
        assert.strictEqual(await db.getPlatformKv(key), values[results.indexOf(true)]);
        const current = await db.getPlatformKv(key);
        assert.strictEqual(await db.replacePlatformKvIfValue(key, 'stale', null), false);
        assert.strictEqual(await db.replacePlatformKvIfValue(key, current, null), true);
        assert.strictEqual(await db.getPlatformKv(key), null, 'deleted');
      });

      it('[PLKV09] platform-kv keyspace isolated from access-state / user-core', async () => {
        const suffix = cuid();
        const kvKey = 'iso-plkv/' + suffix;
        await db.setPlatformKv(kvKey, 'kv-value');
        await db.setAccessState('iso-as-' + suffix, { v: 1 }, Date.now() + 60_000);
        await db.setUserCore('iso-uc-' + suffix, 'core-a');

        assert.strictEqual(await db.getPlatformKv(kvKey), 'kv-value');
        assert.ok(await db.getAccessState('iso-as-' + suffix));
        assert.strictEqual(await db.getUserCore('iso-uc-' + suffix), 'core-a');
      });
    });

    describe('[INVCL] claimInvitationToken() / releaseInvitationToken()', () => {
      const info = () => ({ createdAt: Date.now(), createdBy: 'admin', description: 'd', keyHashed: true });

      it('[INVCL1] claims an unconsumed token once, keeping its other fields', async () => {
        const key = 'k' + cuid();
        await db.createInvitationToken(key, info());
        assert.strictEqual(await db.claimInvitationToken(key, 'alice', 1700000000000), true);
        const stored = await db.getInvitationToken(key);
        assert.strictEqual(stored.consumedBy, 'alice');
        assert.strictEqual(stored.consumedAt, 1700000000000);
        assert.strictEqual(stored.description, 'd');
        assert.strictEqual(stored.keyHashed, true);
        assert.strictEqual(await db.claimInvitationToken(key, 'bob', 1700000000001), false);
        assert.strictEqual((await db.getInvitationToken(key)).consumedBy, 'alice');
      });

      it('[INVCL2] concurrent claims: exactly one true', async () => {
        const key = 'k' + cuid();
        await db.createInvitationToken(key, info());
        const results = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((u) => db.claimInvitationToken(key, u, Date.now())));
        assert.strictEqual(results.filter(Boolean).length, 1);
      });

      it('[INVCL3] a missing token cannot be claimed', async () => {
        assert.strictEqual(await db.claimInvitationToken('k' + cuid(), 'alice', Date.now()), false);
      });

      it('[INVCL4] release frees the claim only for its holder', async () => {
        const key = 'k' + cuid();
        await db.createInvitationToken(key, info());
        await db.claimInvitationToken(key, 'alice', Date.now());
        await db.releaseInvitationToken(key, 'bob');
        assert.strictEqual((await db.getInvitationToken(key)).consumedBy, 'alice');
        await db.releaseInvitationToken(key, 'alice');
        const stored = await db.getInvitationToken(key);
        assert.strictEqual(stored.consumedBy, undefined);
        assert.strictEqual(stored.consumedAt, undefined);
        assert.strictEqual(stored.description, 'd');
        assert.strictEqual(await db.claimInvitationToken(key, 'bob', Date.now()), true);
      });
    });

    describe('[PLIC] checkStoreIntegrity()', () => {
      it('[PLIC01] reports a healthy store as ok, with no duplicate keys', async () => {
        await db.setPlatformKv('plic/' + cuid(), 'v');
        await db.setUserCore('plic-' + cuid(), 'core-a');
        const report = await db.checkStoreIntegrity();
        assert.strictEqual(report.ok, true, JSON.stringify(report));
        assert.deepStrictEqual(report.duplicateKeys, []);
        // structural: the engine's own messages (['ok'] when clean), or null when it has none
        if (report.structural !== null) assert.deepStrictEqual(report.structural, ['ok']);
      });

      it('[PLIC02] does not write: the store is unchanged after a check', async () => {
        const key = 'plic/' + cuid();
        await db.setPlatformKv(key, 'before');
        const before = await db.exportAll();
        await db.checkStoreIntegrity();
        assert.deepStrictEqual(await db.exportAll(), before);
        assert.strictEqual(await db.getPlatformKv(key), 'before');
      });
    });
  });
}
