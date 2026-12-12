/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PLATCFG] the platform-wide configuration rows (business/src/platformConfig)
 * on a real platform engine: schema checks, compare-and-set writes and the
 * revision under concurrency, the scope load (invalid rows skipped), local
 * overrides, cores behind, the explicit seed, the periodic check, the change
 * history and the revisions a restart must reach. Run by each engine's
 * PlatformDB conformance suite.
 * @param {Function} getDB - async function returning an initialized PlatformDB instance
 */
export default function platformConfigConformance (getDB) {
  const assert = require('node:assert/strict');
  const pc = require('business/src/platformConfig/index.ts');

  const TEST_SCHEMA = Object.freeze({
    'service.name': { schema: { type: 'string', minLength: 1, maxLength: 80 }, appliesAt: 'live', sensitive: false, capability: 'config' },
    'service.home': { schema: { type: 'string', pattern: '^https?://' }, appliesAt: 'live', sensitive: false, capability: 'config' },
    'auth.passwordComplexityMinLength': { schema: { type: 'integer', minimum: 4, maximum: 64 }, appliesAt: 'live', sensitive: true, capability: 'config' }
  });
  // The same, plus a key whose value cannot apply on a core without `feature.enabled` in its files.
  const CHECKED_SCHEMA = Object.freeze({
    ...TEST_SCHEMA,
    'service.support': {
      schema: { type: 'string', maxLength: 80 },
      appliesAt: 'live',
      sensitive: false,
      capability: 'config',
      localCheck: (config, value) => value === 'needs-feature' && config.getLocal('feature:enabled') !== true ? 'no feature on this core' : null
    }
  });
  const BY = Object.freeze({ kind: 'cli', coreId: 'core-a' });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A configuration with a local layer and the platform-store scope above it. */
  function fakeConfig (local = {}) {
    let store = {};
    let coreStore = {};
    const at = (tree, path) => path.split(':').reduce((n, s) => (n == null ? undefined : n[s]), tree);
    return {
      replaceScopeConfig (scope, obj) {
        assert.ok(['core-store', 'platform-store', 'store-cache'].includes(scope), scope);
        if (scope === 'platform-store') store = obj;
        if (scope === 'core-store') coreStore = obj;
      },
      get (path) {
        const c = at(coreStore, path);
        if (c !== undefined) return c;
        const v = at(store, path);
        return v !== undefined ? v : at(local, path);
      },
      getLocal (path) { return at(local, path); },
      storeTree: () => store
    };
  }

  describe('[PLATCFG] platform configuration rows on the platform store', function () {
    this.timeout(20000);
    let db;

    // Only this family's rows are removed: the store may be the one other
    // suites use (a full wipe would leave their accounts without platform rows).
    async function ownRows () {
      return (await db.listAllPlatformKvEntries())
        .filter(({ key }) => key.startsWith(pc.ROW_PREFIX) || key === pc.REV_KEY || key.startsWith(pc.CORE_REV_PREFIX) ||
          key.startsWith(pc.HISTORY_PREFIX) || key === pc.RESTART_REV_KEY);
    }
    async function clean () {
      for (const { key } of await ownRows()) await db.deletePlatformKv(key);
    }

    before(async () => {
      db = await getDB();
      await clean();
      pc.setSchemaForTests(TEST_SCHEMA);
    });

    after(async () => {
      pc.setSchemaForTests(null);
      await clean();
    });

    afterEach(clean);

    it('[PLATCFG1] set, get, list: validated, the revision bumps, the writer is recorded', async () => {
      assert.equal(await pc.currentRev(db), 0);
      const first = await pc.setEntry(db, 'service.name', 'First', BY);
      assert.equal(first.before, null);
      assert.equal(first.after.value, 'First');
      assert.deepEqual(first.after.updatedBy, { kind: 'cli', coreId: 'core-a' });
      assert.equal(first.rev, 1);
      const second = await pc.setEntry(db, 'service.name', 'Second', { kind: 'session', userId: 'u1', coreId: 'core-b' });
      assert.equal(second.before.value, 'First');
      assert.equal(second.rev, 2);
      const read = await pc.getEntry(db, 'service.name');
      assert.equal(read.value, 'Second');
      assert.deepEqual(read.updatedBy, { kind: 'session', userId: 'u1', coreId: 'core-b' });
      assert.ok(read.updatedAt > 0);
      assert.deepEqual((await pc.listEntries(db)).map((e) => e.key), ['service.name']);
      assert.equal(await pc.currentRev(db), 2);
    });

    it('[PLATCFG2] a key outside the schema, or a value its schema refuses, is not written', async () => {
      await assert.rejects(pc.setEntry(db, 'service.terms', 'x', BY), pc.UnknownKeyError);
      await assert.rejects(pc.setEntry(db, 'bad_key', 'x', BY), pc.UnknownKeyError);
      await assert.rejects(pc.setEntry(db, 'service.home', 'ftp://x', BY), (err) => err instanceof pc.InvalidValueError && err.errors.length > 0);
      await assert.rejects(pc.setEntry(db, 'service.name', '', BY), pc.InvalidValueError);
      await assert.rejects(pc.setEntry(db, 'service.name', undefined, BY), pc.InvalidValueError);
      await assert.rejects(pc.setEntry(db, 'service.name', 'x', { kind: 'other', coreId: 'a' }), /updatedBy/);
      assert.deepEqual(await pc.listEntries(db), []);
      assert.equal(await pc.currentRev(db), 0);
    });

    it('[PLATCFG3] unset: the row goes, the revision bumps once; a stale row of an unknown key can be removed', async () => {
      await pc.setEntry(db, 'service.name', 'X', BY);
      const removed = await pc.unsetEntry(db, 'service.name', BY);
      assert.equal(removed.before.value, 'X');
      assert.equal(removed.rev, 2);
      assert.equal(await pc.getEntry(db, 'service.name'), null);
      const again = await pc.unsetEntry(db, 'service.name', BY);
      assert.equal(again.before, null);
      assert.equal(again.rev, 2, 'nothing to delete: no bump');
      await assert.rejects(pc.unsetEntry(db, 'service.terms', BY), pc.UnknownKeyError);
      await db.setPlatformKv('platform-config/service.terms', JSON.stringify({ value: 'old', updatedAt: 1, updatedBy: BY }));
      assert.equal((await pc.unsetEntry(db, 'service.terms', BY)).before.value, 'old');
      assert.equal(await db.getPlatformKv('platform-config/service.terms'), null);
    });

    it('[PLATCFG4] concurrent writes: every write lands and bumps the revision once', async () => {
      const writes = [];
      for (let i = 0; i < 4; i++) {
        writes.push(pc.setEntry(db, 'service.name', 'n' + i, BY));
        writes.push(pc.setEntry(db, 'service.home', 'https://h' + i + '.example', BY));
      }
      const results = await Promise.all(writes);
      assert.equal(await pc.currentRev(db), 8);
      assert.deepEqual(results.map((r) => r.rev).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
      assert.deepEqual((await pc.listEntries(db)).map((e) => e.key), ['service.home', 'service.name']);
    });

    it('[PLATCFG5] loadScope: valid rows fill the scope, unknown, refused and malformed rows are skipped, the core revision is recorded', async () => {
      await pc.setEntry(db, 'service.name', 'Stored', BY);
      await pc.setEntry(db, 'auth.passwordComplexityMinLength', 12, BY);
      await db.setPlatformKv('platform-config/service.home', JSON.stringify({ value: 'ftp://refused', updatedAt: 1, updatedBy: BY }));
      await db.setPlatformKv('platform-config/service.unknown', JSON.stringify({ value: 'x', updatedAt: 1, updatedBy: BY }));
      await db.setPlatformKv('platform-config/service.malformed', '{not json');
      const config = fakeConfig({ service: { name: 'Local', home: 'https://local.example' } });
      const state = await pc.loadScope(config, db, 'core-a');
      assert.equal(state.rev, 2);
      assert.deepEqual(state.keys, ['auth.passwordComplexityMinLength', 'service.name']);
      assert.deepEqual(config.storeTree(), { auth: { passwordComplexityMinLength: 12 }, service: { name: 'Stored' } });
      assert.equal(config.get('service:name'), 'Stored');
      assert.equal(config.get('service:home'), 'https://local.example', 'the local value stays for a refused row');
      assert.deepEqual(JSON.parse(await db.getPlatformKv('core-config-rev/core-a')).rev, 2);
      assert.deepEqual(pc.loadedState(), { rev: 2, keys: state.keys, coreKeys: [] });
      await pc.unsetEntry(db, 'service.name', BY);
      await pc.unsetEntry(db, 'auth.passwordComplexityMinLength', BY);
      await pc.loadScope(config, db, 'core-a');
      assert.deepEqual(config.storeTree(), {});
      assert.equal(config.get('service:name'), 'Local', 'back to the local value');
    });

    it('[PLATCFG6] localOverrides: only a row hiding a different local value', async () => {
      await pc.setEntry(db, 'service.name', 'Stored', BY);
      await pc.setEntry(db, 'service.home', 'https://same.example', BY);
      await pc.setEntry(db, 'auth.passwordComplexityMinLength', 10, BY);
      const config = fakeConfig({ service: { name: 'Local', home: 'https://same.example', terms: 'https://t.example' } });
      assert.deepEqual(await pc.localOverrides(config, db), [{ key: 'service.name', local: 'Local' }]);
      assert.deepEqual(await pc.localOverrides(fakeConfig({}), db), [], 'no local value: no override');
    });

    it('[PLATCFG7] coresBehind: cores that did not load the current revision', async () => {
      assert.deepEqual(await pc.coresBehind(db, ['core-a', 'core-b']), [], 'nothing written yet');
      await pc.setEntry(db, 'service.name', 'A', BY);
      await pc.loadScope(fakeConfig(), db, 'core-a');
      await pc.loadScope(fakeConfig(), db, 'core-b');
      await pc.setEntry(db, 'service.name', 'B', BY);
      await pc.loadScope(fakeConfig(), db, 'core-a');
      assert.deepEqual(await pc.coresBehind(db, ['core-a', 'core-b', 'core-c']), [{ coreId: 'core-b', rev: 1 }, { coreId: 'core-c', rev: null }]);
    });

    it('[PLATCFG8] seed: copies the local values where no row exists, once', async () => {
      await pc.setEntry(db, 'service.home', 'https://stored.example', BY);
      const config = fakeConfig({ service: { name: 'Local name', home: 'https://local.example' }, auth: { passwordComplexityMinLength: 2 } });
      const out = await pc.seed(config, db, BY);
      assert.deepEqual(out.written, ['service.name']);
      assert.deepEqual(out.skipped.map((s) => s.key).sort(), ['auth.passwordComplexityMinLength', 'service.home']);
      assert.equal(out.rev, 2);
      assert.equal((await pc.getEntry(db, 'service.home')).value, 'https://stored.example', 'an existing row is kept');
      assert.equal((await pc.getEntry(db, 'service.name')).value, 'Local name');
      const again = await pc.seed(config, db, BY, ['service.name']);
      assert.deepEqual(again.written, []);
      assert.equal(again.rev, 2);
      await assert.rejects(pc.seed(config, db, BY, ['service.terms']), pc.UnknownKeyError);
    });

    it('[PLATCFG8B] seed: a key outside the schema refuses the whole seed, nothing written', async () => {
      const config = fakeConfig({ service: { name: 'Local name' } });
      await assert.rejects(pc.seed(config, db, BY, ['service.name', 'service.terms']), pc.UnknownKeyError);
      assert.equal(await pc.getEntry(db, 'service.name'), null);
      assert.equal(await pc.currentRev(db), 0);
    });

    it('[PLATCFG9] the periodic check reloads after a change written elsewhere', async () => {
      const config = fakeConfig({ platform: { configPollSeconds: 1 }, service: { name: 'Local' } });
      await pc.loadScope(config, db, 'core-a');
      const changes = [];
      const stop = pc.startPolling(config, db, 'core-a', (state) => changes.push(state.rev));
      try {
        await pc.setEntry(db, 'service.name', 'From core B', { kind: 'session', userId: 'u', coreId: 'core-b' });
        // The new values are in place before the change callback runs (loadScope
        // still writes this core's revision), so wait for both.
        for (let i = 0; i < 30 && (config.get('service:name') !== 'From core B' || changes.length === 0); i++) await sleep(100);
        assert.equal(config.get('service:name'), 'From core B');
        assert.deepEqual(changes, [1]);
      } finally {
        stop();
      }
      assert.equal(pc.pollSeconds(fakeConfig({ platform: { configPollSeconds: 0 } })), 15);
      assert.equal(pc.pollSeconds(fakeConfig({ platform: { configPollSeconds: 'x' } })), 15);
      assert.equal(pc.pollSeconds(fakeConfig({ platform: { configPollSeconds: 30 } })), 30);
    });

    it('[PLATCFG10] an unused store gets no write; the core revision is written only when it changes', async () => {
      const config = fakeConfig({ service: { name: 'Local' } });
      await pc.loadScope(config, db, 'core-a');
      assert.deepEqual(await ownRows(), [], 'upgrade with no row: nothing written');
      await pc.setEntry(db, 'service.name', 'A', BY);
      await pc.loadScope(config, db, 'core-a');
      const recorded = await db.getPlatformKv('core-config-rev/core-a');
      assert.equal(JSON.parse(recorded).rev, 1);
      await sleep(5);
      await pc.loadScope(config, db, 'core-a');
      assert.equal(await db.getPlatformKv('core-config-rev/core-a'), recorded, 'same revision: not written again');
    });

    it('[PLATCFG12] this core\'s switch: ignore loads nothing, localOnly skips its keys, a failing local check skips the row; overrides follow', async () => {
      pc.setSchemaForTests(CHECKED_SCHEMA);
      try {
        await pc.setEntry(db, 'service.name', 'Stored', BY);
        await pc.setEntry(db, 'service.home', 'https://stored.example', BY);
        await pc.setEntry(db, 'service.support', 'needs-feature', BY);
        const local = { service: { name: 'Local', home: 'https://local.example', support: 'local support' } };
        const plain = fakeConfig(local);
        assert.deepEqual((await pc.loadScope(plain, db, 'core-a')).keys, ['service.home', 'service.name'], 'the checked row is not applied');
        assert.equal(plain.get('service:support'), 'local support');
        assert.deepEqual(pc.rowNotApplied(plain, { key: 'service.support', value: 'needs-feature' }).reason, 'not-applicable');
        assert.equal(pc.rowNotApplied(plain, { key: 'service.support', value: 'other' }), null);
        const withFeature = fakeConfig({ ...local, feature: { enabled: true } });
        assert.deepEqual((await pc.loadScope(withFeature, db, 'core-a')).keys, ['service.home', 'service.name', 'service.support']);
        const pinned = fakeConfig({ ...local, platform: { configStore: { localOnly: ['service.name'] } } });
        assert.deepEqual((await pc.loadScope(pinned, db, 'core-a')).keys, ['service.home']);
        assert.equal(pinned.get('service:name'), 'Local');
        assert.deepEqual((await pc.localOverrides(pinned, db)).map((o) => o.key), ['service.home'], 'a pinned row hides nothing');
        const ignoring = fakeConfig({ ...local, platform: { configStore: { ignore: true } } });
        const state = await pc.loadScope(ignoring, db, 'core-b');
        assert.deepEqual(state, { rev: 3, keys: [], coreKeys: [] });
        assert.deepEqual(ignoring.storeTree(), {});
        assert.equal(ignoring.get('service:name'), 'Local');
        assert.deepEqual(await pc.localOverrides(ignoring, db), []);
        assert.equal(JSON.parse(await db.getPlatformKv('core-config-rev/core-b')).rev, 3, 'an ignoring core is not reported behind');
      } finally {
        pc.setSchemaForTests(TEST_SCHEMA);
      }
    });

    it('[PLATCFG13] ifRev: written only on the revision given; a moved revision or a row changed in between throws, nothing written', async () => {
      const first = await pc.setEntry(db, 'service.name', 'A', BY, { ifRev: 0 });
      assert.equal(first.rev, 1);
      await assert.rejects(pc.setEntry(db, 'service.name', 'B', BY, { ifRev: 0 }), (err) => err instanceof pc.RevisionMovedError && err.rev === 1);
      assert.equal((await pc.getEntry(db, 'service.name')).value, 'A');
      const second = await pc.setEntry(db, 'service.home', 'https://h.example', BY, { ifRev: 1 });
      assert.equal(second.rev, 2);
      await assert.rejects(pc.unsetEntry(db, 'service.name', BY, { ifRev: 1 }), pc.RevisionMovedError);
      assert.notEqual(await pc.getEntry(db, 'service.name'), null);
      assert.equal((await pc.unsetEntry(db, 'service.name', BY, { ifRev: 2 })).before.value, 'A');
      assert.equal(await pc.currentRev(db), 3);
      // The row changes between the reads and the write (a writer whose bump did not land yet).
      const racing = {
        getPlatformKv: (k) => db.getPlatformKv(k),
        setPlatformKv: (k, v) => db.setPlatformKv(k, v),
        setPlatformKvIfAbsent: async (k, v) => {
          if (k === pc.ROW_PREFIX + 'service.name') await db.setPlatformKv(k, JSON.stringify({ value: 'Other', updatedAt: 1, updatedBy: BY }));
          return await db.setPlatformKvIfAbsent(k, v);
        },
        replacePlatformKvIfValue: (k, e, n) => db.replacePlatformKvIfValue(k, e, n),
        listPlatformKvEntries: (p) => db.listPlatformKvEntries(p)
      };
      await assert.rejects(pc.setEntry(racing, 'service.name', 'Mine', BY, { ifRev: 3 }), pc.RevisionMovedError);
      assert.equal((await pc.getEntry(db, 'service.name')).value, 'Other', 'the other writer is kept');
      assert.equal(await pc.currentRev(db), 3, 'no bump for a write that did not land');
    });

    it('[PLATCFG14] a stored `updatedBy` of another shape reads as an unknown writer, the value is kept', async () => {
      const unknown = { kind: 'cli', coreId: 'unknown' };
      const cases = [
        [{ kind: 'session', userId: 'u1', coreId: 'core-b', extra: '<script>' }, { kind: 'session', userId: 'u1', coreId: 'core-b' }],
        [{ kind: 'admin-key', coreId: 'core-b' }, { kind: 'admin-key', coreId: 'core-b' }],
        [{ kind: 'root', coreId: 'core-b' }, unknown],
        [{ kind: 'cli', coreId: 42 }, unknown],
        [{ kind: 'cli', coreId: '' }, unknown],
        [{ kind: 'session', userId: { $gt: '' }, coreId: 'core-b' }, unknown],
        [{ kind: 'cli', coreId: 'x'.repeat(201) }, unknown],
        [['cli'], unknown],
        ['cli', unknown],
        [null, unknown]
      ];
      for (const [stored, expected] of cases) {
        await db.setPlatformKv(pc.ROW_PREFIX + 'service.name', JSON.stringify({ value: 'Stored', updatedAt: 1, updatedBy: stored }));
        const read = await pc.getEntry(db, 'service.name');
        assert.equal(read.value, 'Stored');
        assert.deepEqual(read.updatedBy, expected, JSON.stringify(stored));
        assert.deepEqual((await pc.listEntries(db))[0].updatedBy, expected);
      }
    });

    it('[PLATCFG11] a write whose revision bump fails still answers; the periodic full reload loads the row', async () => {
      // A store whose writes of the revision row fail (the row writes go through).
      const failRev = (key) => { if (key === pc.REV_KEY) throw new Error('store unavailable (test)'); };
      const flaky = {
        getPlatformKv: (k) => db.getPlatformKv(k),
        setPlatformKv: (k, v) => db.setPlatformKv(k, v),
        setPlatformKvIfAbsent: async (k, v) => { failRev(k); return await db.setPlatformKvIfAbsent(k, v); },
        replacePlatformKvIfValue: async (k, e, n) => { failRev(k); return await db.replacePlatformKvIfValue(k, e, n); },
        listPlatformKvEntries: (p) => db.listPlatformKvEntries(p)
      };
      const config = fakeConfig({ platform: { configPollSeconds: 1 }, service: { name: 'Local' } });
      await pc.loadScope(config, db, 'core-a');
      const written = await pc.setEntry(flaky, 'service.name', 'Written', BY);
      assert.deepEqual({ rev: written.rev, revBumped: written.revBumped, after: written.after.value }, { rev: 0, revBumped: false, after: 'Written' });
      assert.equal((await pc.getEntry(db, 'service.name')).value, 'Written', 'the row landed');
      assert.equal(await pc.currentRev(db), 0, 'the revision did not move');
      const stop = pc.startPolling(config, db, 'core-a', undefined, { fullReloadEvery: 2 });
      try {
        for (let i = 0; i < 50 && config.get('service:name') !== 'Written'; i++) await sleep(100);
        assert.equal(config.get('service:name'), 'Written', 'loaded by the full reload, with no revision change');
      } finally {
        stop();
      }
      const removed = await pc.unsetEntry(flaky, 'service.name', BY);
      assert.deepEqual({ before: removed.before.value, revBumped: removed.revBumped }, { before: 'Written', revBumped: false });
      assert.equal(await pc.getEntry(db, 'service.name'), null);
      assert.deepEqual(await pc.listHistory(db), [], 'a change without its revision is not recorded');
    });

    it('[PLATCFG15] history: every change under its revision, newest first, a sensitive value as its fingerprint; a revert needs the row unchanged since', async () => {
      const fp = { fingerprint: (key, value) => 'fp-' + key.length + '-' + String(value).length };
      await pc.setEntry(db, 'service.name', 'First', BY);
      await pc.setEntry(db, 'service.name', 'Second', { kind: 'session', userId: 'u1', coreId: 'core-b' });
      await pc.setEntry(db, 'auth.passwordComplexityMinLength', 12, BY, fp);
      await pc.setEntry(db, 'auth.passwordComplexityMinLength', 14, BY);
      await pc.unsetEntry(db, 'service.name', BY);
      const config = fakeConfig({ service: { home: 'https://seeded.example' } });
      await pc.seed(config, db, BY, ['service.home']);
      const history = await pc.listHistory(db);
      assert.deepEqual(history.map((h) => h.rev), [6, 5, 4, 3, 2, 1]);
      assert.deepEqual(history.map((h) => h.changes), [
        [{ key: 'service.home', before: null, after: { value: 'https://seeded.example' } }],
        [{ key: 'service.name', before: { value: 'Second' }, after: null }],
        [{ key: 'auth.passwordComplexityMinLength', before: { set: true }, after: { set: true } }],
        [{ key: 'auth.passwordComplexityMinLength', before: null, after: { set: true, fingerprint: 'fp-32-2' } }],
        [{ key: 'service.name', before: { value: 'First' }, after: { value: 'Second' } }],
        [{ key: 'service.name', before: null, after: { value: 'First' } }]
      ]);
      assert.deepEqual(history[4].updatedBy, { kind: 'session', userId: 'u1', coreId: 'core-b' });
      assert.ok(history[0].at > 0);
      assert.ok(!JSON.stringify(history.map((h) => h.changes)).includes('14'), 'no sensitive value in the history');
      assert.deepEqual((await pc.getHistory(db, 5)).changes, history[1].changes);
      assert.equal(await pc.getHistory(db, 99), null);
      // Revert: the row must still hold the change's `after`.
      const current = async (key) => await pc.getEntry(db, key);
      assert.equal(pc.revertProblem(history[0].changes[0], await current('service.home')), null);
      assert.equal(pc.revertProblem(history[1].changes[0], await current('service.name')), null, 'a removal: the row is still absent');
      assert.match(pc.revertProblem(history[4].changes[0], await current('service.name')), /changed since/);
      assert.match(pc.revertProblem(history[3].changes[0], await current('auth.passwordComplexityMinLength')), /sensitive/);
      assert.match(pc.revertProblem({ key: 'other.key', before: null, after: { value: 1 } }, null), /not a key of this release/);
      // A malformed row is left out.
      await db.setPlatformKv(pc.HISTORY_PREFIX + '000000000999', '{"rev":"x"}');
      assert.equal((await pc.listHistory(db)).length, 6);
    });

    it('[PLATCFG16] the history keeps the last HISTORY_MAX changes', async function () {
      this.timeout(120000);
      for (let i = 0; i < pc.HISTORY_MAX + 3; i++) await pc.setEntry(db, 'service.name', 'n' + i, BY);
      const history = await pc.listHistory(db);
      assert.equal(history.length, pc.HISTORY_MAX);
      assert.equal(history[0].rev, pc.HISTORY_MAX + 3);
      assert.equal(history[history.length - 1].rev, 4, 'the three oldest removed');
    });

    it('[PLATCFG17] a change of a key read at boot records the revision a restart must reach; restartPending compares each core\'s boot revisions', async () => {
      pc.setSchemaForTests({
        ...TEST_SCHEMA,
        'service.terms': { schema: { type: 'string', maxLength: 80 }, appliesAt: 'restart', sensitive: false, capability: 'config' },
        'service.support': { schema: { type: 'string', maxLength: 80 }, appliesAt: 'host-restart', sensitive: false, capability: 'config' }
      });
      try {
        await pc.setEntry(db, 'service.name', 'Live', BY);
        assert.deepEqual(await pc.restartRevs(db), { rev: 0, hostRev: 0 }, 'a live key needs no restart');
        assert.deepEqual(await pc.restartPending(db, ['core-a', 'core-b']), { workers: [], host: [] });
        const config = fakeConfig({});
        await pc.loadScope(config, db, 'core-a');
        await pc.recordBoot(db, 'core-a', 1, true);
        await pc.setEntry(db, 'service.terms', 'https://terms.example', BY);
        assert.deepEqual(await pc.restartRevs(db), { rev: 2, hostRev: 0 });
        assert.deepEqual(await pc.restartPending(db, ['core-a', 'core-b']), { workers: ['core-a', 'core-b'], host: [] }, 'core-b never recorded a boot');
        // A process of core-a loads revision 2: its record keeps the boot revisions.
        await pc.loadScope(config, db, 'core-a');
        const row = JSON.parse(await db.getPlatformKv(pc.CORE_REV_PREFIX + 'core-a'));
        assert.deepEqual({ rev: row.rev, bootRev: row.bootRev, hostBootRev: row.hostBootRev }, { rev: 2, bootRev: 1, hostBootRev: 1 });
        assert.deepEqual((await pc.restartPending(db, ['core-a'])).workers, ['core-a'], 'loaded is not restarted');
        // Its workers restarted on revision 2.
        await pc.recordBoot(db, 'core-a', 2, false);
        assert.deepEqual(await pc.restartPending(db, ['core-a']), { workers: [], host: [] });
        // A key read by the master: a restart of the service on the host.
        await pc.setEntry(db, 'service.support', 'master', BY);
        assert.deepEqual(await pc.restartRevs(db), { rev: 2, hostRev: 3 });
        assert.deepEqual(await pc.restartPending(db, ['core-a']), { workers: [], host: ['core-a'] });
        await pc.recordBoot(db, 'core-a', 3, true);
        assert.deepEqual(await pc.restartPending(db, ['core-a']), { workers: [], host: [] });
        // Removing a restart key's row needs the restart too.
        await pc.unsetEntry(db, 'service.terms', BY);
        assert.deepEqual(await pc.restartRevs(db), { rev: 4, hostRev: 3 });
        assert.deepEqual((await pc.restartPending(db, ['core-a'])).workers, ['core-a']);
      } finally {
        pc.setSchemaForTests(TEST_SCHEMA);
      }
    });
  });
}
