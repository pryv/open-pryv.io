/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { RestoreOrchestrator } = require('business/src/backup/RestoreOrchestrator.ts');

/**
 * [RSTX] the restore precheck finds text PostgreSQL cannot store (a NUL
 * character, a lone UTF-16 surrogate) in every collection it reads, only
 * for the stores that refuse it, from a stub backup reader: engine-agnostic,
 * no database row.
 */

const ALL = { base: true, managed: true, platform: true };

async function * each (items) { for (const i of items) yield i; }

/** A backup account whose every collection holds one bad item (or valid text with `valid`). */
function account (valid = false) {
  const bad = (text) => valid ? 'fine \u{1F600} text' : text;
  return {
    readStreams: () => each([{ id: 's-ok', name: 'ok \u{1F600}' }, { id: 's1', clientData: { [bad('k\u0000')]: 1 } }]),
    readAccesses: () => each([{ id: 'a1', name: bad('app \ud800') }]),
    readProfile: () => each([{ id: 'p1', data: { x: bad('a\u0000b') } }]),
    readWebhooks: () => each([{ id: 'w1', url: bad('https://h.test/\u0000') }]),
    readEvents: () => each([{ id: 'e1', attachments: [{ fileName: bad('f\udc00.txt') }] }]),
    readManagedStreams: () => each([{ id: 'ms1', name: bad('m\u0000') }]),
    readManagedEvents: () => each([{ id: 'me1', content: bad('c\u0000') }]),
    readExternalIds: () => each([{ namespace: 'n', externalId: bad('x\u0000') }]),
    readSsoBindings: () => each([{ id: 'sb1', sub: bad('\ud83d') }]),
    readAccountData: async () => ({ passwords: [], storeKeyValues: [], storeKeyValuesFormat: 2, accountFields: [{ field: 'email', value: bad('a\ud800@h.test'), time: 1 }] })
  };
}

function orchestrator (refusal = ALL) {
  const orch = Object.create(RestoreOrchestrator.prototype);
  orch.logger = { warnings: [], info () {}, error () {}, warn (m) { orch.logger.warnings.push(m); } };
  orch._refusesUnstorableText = async () => refusal;
  return orch;
}

function readerOf (accounts, more = {}) {
  return { openUser: async (id) => accounts[id], ...more };
}

const EXPECTED = {
  streams: 'streams: text PostgreSQL cannot store, in: s1 (a NUL character at clientData["k?"])',
  accesses: 'accesses: text PostgreSQL cannot store, in: a1 (a lone UTF-16 surrogate at name)',
  profile: 'profile: text PostgreSQL cannot store, in: p1 (a NUL character at data.x)',
  webhooks: 'webhooks: text PostgreSQL cannot store, in: w1 (a NUL character at url)',
  events: 'events: text PostgreSQL cannot store, in: e1 (a lone UTF-16 surrogate at attachments[0].fileName)',
  managedStreams: 'managed streams: text PostgreSQL cannot store, in: ms1 (a NUL character at name)',
  managedEvents: 'managed events: text PostgreSQL cannot store, in: me1 (a NUL character at content)',
  externalIds: 'external ids: text PostgreSQL cannot store, in: #1 (a NUL character at externalId)',
  ssoBindings: 'SSO bindings: text PostgreSQL cannot store, in: sb1 (a lone UTF-16 surrogate at sub)',
  accountData: 'account data: text PostgreSQL cannot store, in: a lone UTF-16 surrogate at accountFields[0].value'
};
const BASE = ['streams', 'accesses', 'profile', 'webhooks', 'events', 'accountData'];
const MANAGED = ['managedStreams', 'managedEvents'];
const PLATFORM = ['externalIds', 'ssoBindings'];

async function problemsOf (refusal, valid = false) {
  const orch = orchestrator(refusal);
  const problems = await orch._importProblems(readerOf({ u1: account(valid) }), { userId: 'u1', targetUserId: 'u1' }, true, null, refusal);
  return { problems, warnings: orch.logger.warnings };
}

describe('[RSTX] restore precheck: text PostgreSQL cannot store', function () {
  it('[RSTX1] names one problem per collection, with the item and where, when every store refuses it', async function () {
    const { problems, warnings } = await problemsOf(ALL);
    assert.deepStrictEqual(problems.sort(), [...BASE, ...MANAGED, ...PLATFORM].map((k) => EXPECTED[k]).sort());
    assert.strictEqual(warnings.length, 10, 'one warning per item: ' + warnings.join('\n'));
    for (const p of problems) assert.ok(p.isWellFormed() && !p.includes('\u0000'), 'printable: ' + JSON.stringify(p));
  });

  it('[RSTX2] the managed store alone refusing: the managed collections only', async function () {
    const { problems } = await problemsOf({ base: false, managed: true, platform: false });
    assert.deepStrictEqual(problems.sort(), MANAGED.map((k) => EXPECTED[k]).sort());
  });

  it('[RSTX3] the base engine alone refusing: the account collections and data only', async function () {
    const { problems } = await problemsOf({ base: true, managed: false, platform: false });
    assert.deepStrictEqual(problems.sort(), BASE.map((k) => EXPECTED[k]).sort());
  });

  it('[RSTX4] the platform store alone refusing: the external ids and SSO bindings only', async function () {
    const { problems } = await problemsOf({ base: false, managed: false, platform: true });
    assert.deepStrictEqual(problems.sort(), PLATFORM.map((k) => EXPECTED[k]).sort());
  });

  it('[RSTX5] valid text (an emoji: a surrogate pair) is no problem', async function () {
    const { problems, warnings } = await problemsOf(ALL, true);
    assert.deepStrictEqual(problems, []);
    assert.deepStrictEqual(warnings, []);
  });

  it('[RSTX6] a whole-backup precheck names the retained managed data and the platform rows, at most 10 items each, every item logged', async function () {
    const events = [];
    for (let i = 0; i < 12; i++) events.push({ id: 'ev' + i, content: 'x\u0000' });
    const retained = [{
      record: { userId: 'gone1', deletedAt: 1 },
      hasData: true,
      readStreams: () => each([{ id: 'rs1', name: 'r\ud800' }]),
      readEvents: () => each(events)
    }, {
      record: { userId: 'gone2', deletedAt: 1 },
      hasData: true,
      readStreams: () => each([{ id: 'ok', name: 'fine' }]),
      readEvents: () => each([])
    }];
    const platformRead = {
      data: [{ username: 'alice', field: 'email', value: 'a\u0000@h.test', isUnique: true }, { username: 'bob', field: 'email', value: 'b@h.test', isUnique: true }],
      skipped: 0,
      mappingUsernames: [],
      defaultCoreId: null,
      extIdNamespaces: [{ key: 'ext-id-namespace/n\nx', value: 'v\u0000' }],
      erasureLedger: [],
      dnsRecords: []
    };
    const orch = orchestrator();
    const reader = readerOf({ u1: account(true) }, { readManagedRetained: () => each(retained) });
    await assert.rejects(orch._precheckImports(reader, [{ userId: 'u1', username: 'u1', targetUserId: 'u1' }], { overwrite: true }, null, { platformRead, managedRetained: true }), (err) => {
      assert.ok(!err.message.includes('account(s)'), 'no account refused: ' + err.message);
      assert.ok(err.message.includes('in the managed data retained for erased account gone1: text PostgreSQL cannot store, in: rs1 (a lone UTF-16 surrogate at name), ' +
        'ev0 (a NUL character at content)'), err.message);
      assert.ok(err.message.includes('and 3 more'), 'at most 10 items: ' + err.message);
      assert.ok(!err.message.includes('gone2'), err.message);
      assert.ok(err.message.includes('in the platform rows: text PostgreSQL cannot store, in: alice email (a NUL character at value), ' +
        '"ext-id-namespace/n\\nx" (a NUL character at value)'), err.message);
      assert.match(err.message, /restore the backup on a core whose storage is SQLite/);
      assert.match(err.message, /restores no account while one is refused/);
      return true;
    });
    assert.strictEqual(orch.logger.warnings.length, 13 + 2, 'every item logged: ' + orch.logger.warnings.join('\n'));
  });

  it('[RSTX7] without such text the error carries no advice about it, and a store that accepts it finds none', async function () {
    const orch = orchestrator({ base: false, managed: false, platform: false });
    await orch._precheckImports(readerOf({ u1: account() }), [{ userId: 'u1', username: 'u1', targetUserId: 'u1' }], { overwrite: true }, null, { managedRetained: true });
    const repeated = {
      ...account(true),
      readStreams: () => each([{ id: 's1' }, { id: 's1' }])
    };
    await assert.rejects(orchestrator()._precheckImports(readerOf({ u1: repeated }), [{ userId: 'u1', username: 'u1', targetUserId: 'u1' }], { overwrite: true }, null), (err) => {
      assert.match(err.message, /for 1 account\(s\): user u1 \(u1\): streams: id\(s\) repeated in the backup: s1/);
      assert.ok(!err.message.includes('Text PostgreSQL cannot store'), err.message);
      return true;
    });
  });
});
