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
/* global initTests, initCore, getNewFixture, assert */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const cuid = require('cuid');
const { getMall } = require('mall');
const { integrity } = require('business');

const CLI = path.resolve(__dirname, '../../../bin/cmc-scrub-credentials.js');
const ACCEPT = 'consent/accept-cmc';
const BACK_CHANNEL = 'consent/back-channel-cmc';
const APP = ':_cmc:apps:csv-app';
const INBOX = ':_cmc:inbox';
const INTERNAL = ':_cmc:_internal:responses:csv';

/**
 * [CSVR] bin/cmc-scrub-credentials.js (the CMC records): version rows.
 */
describe('[CSVR] bin/cmc-scrub-credentials.js: version rows and deleted CMC records', function () {
  this.timeout(120000);
  let fixtures, mall, username;
  const token = 'csv-token-' + cuid();
  const dirtyUrl = 'https://' + token + '@peer.example.com/some/';
  const cleanUrl = 'https://peer.example.com/some/';
  const ids = {};
  // The version rows rewritten by a run, and what it must leave as they are.
  const REWRITTEN = ['settledV1', 'settledV2', 'cleanHeadV', 'inboxV', 'retypedV', 'deletedV'];
  const DELETED = ['deletedDirty', 'deletedMidFlight'];

  function runCli (args = []) {
    const res = spawnSync('node', [CLI, '--user', username, ...args], {
      cwd: path.resolve(__dirname, '../../../'),
      env: { ...process.env, ...childStorageEngineEnv() },
      encoding: 'utf8',
      timeout: 90000
    });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok(!(res.stdout + res.stderr).includes(token), 'the output never holds a token');
    return res.stdout;
  }

  async function allRows () {
    const rows = await mall.events.eventsStores.get('local')
      ._getRowsOfTypesPage(username, [ACCEPT, BACK_CHANNEL, 'note/txt', 'test/other'], null, 1000);
    return new Map(rows.map((r) => [r.id, r]));
  }

  const stamps = { time: 1700000000, created: 1500, createdBy: 'a-old', modified: 1550, modifiedBy: 'a-old' };
  async function head (key, data) {
    ids[key] = cuid();
    await mall.events.create(username, { id: ids[key], ...stamps, type: ACCEPT, streamIds: [APP], ...data });
  }
  async function version (key, headKey, data) {
    ids[key] = cuid();
    const row = { ...stamps, type: ACCEPT, streamIds: [APP], ...data };
    const hash = integrity.events.hash({ ...row, id: ids[headKey] });
    await mall.events.create(username, { ...row, id: ids[key], headId: ids[headKey], integrity: hash }, null, true);
  }

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    fixtures = getNewFixture();
    username = 'csv' + cuid.slug().toLowerCase();
    await fixtures.user(username);

    // The record and its versions; the versions hold the status of their time.
    await head('settled', { content: { status: 'completed', capabilityUrl: dirtyUrl, dataGrantAccessId: 'g1' } });
    await version('settledV1', 'settled', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    await version('settledV2', 'settled', { content: { status: 'delivered', capabilityUrl: dirtyUrl, acceptedBy: { apiEndpoint: dirtyUrl, username: 'bob' } } });
    await version('settledV3', 'settled', { content: { status: 'completed', capabilityUrl: cleanUrl } });
    await head('cleanHead', { content: { status: 'completed', capabilityUrl: cleanUrl } });
    await version('cleanHeadV', 'cleanHead', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    await head('inbox', { type: BACK_CHANNEL, streamIds: [INBOX], content: { status: 'completed', apiEndpoint: cleanUrl } });
    await version('inboxV', 'inbox', { type: BACK_CHANNEL, streamIds: [INBOX], content: { apiEndpoint: dirtyUrl } });
    // The record became another type, or was deleted.
    await head('retyped', { type: 'note/txt', content: 'now a note' });
    await version('retypedV', 'retyped', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    await head('deleted', { content: { status: 'completed', capabilityUrl: cleanUrl }, deleted: 1700000005 });
    await version('deletedV', 'deleted', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    // Deleted with its content kept, whatever its status.
    await head('deletedDirty', { content: { status: 'completed', capabilityUrl: dirtyUrl }, deleted: 1700000005 });
    await head('deletedMidFlight', { content: { status: 'pending', capabilityUrl: dirtyUrl }, deleted: 1700000005 });

    // Left as they are: mid-flight, another type, out of scope.
    await head('midFlight', { content: { status: 'delivered', capabilityUrl: cleanUrl } });
    await version('midFlightV', 'midFlight', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    await head('otherType', { content: { status: 'completed', capabilityUrl: cleanUrl } });
    await version('otherTypeV', 'otherType', { type: 'test/other', content: { capabilityUrl: dirtyUrl } });
    await head('internal', { streamIds: [INTERNAL], content: { status: 'completed', capabilityUrl: dirtyUrl } });
    await head('internalDeleted', { streamIds: [INTERNAL], content: { status: 'completed', capabilityUrl: dirtyUrl }, deleted: 1700000005 });
    await version('internalV', 'internal', { streamIds: [INTERNAL], content: { status: 'pending', capabilityUrl: dirtyUrl } });
  });

  after(async function () {
    await fixtures.clean();
  });

  function assertReport (out, { scrubbed, clean, versionRows, deleted }) {
    const lines = out.split('\n').filter((l) => l !== '');
    assert.deepStrictEqual(lines.slice(1), [
      '  users scanned       1',
      '  records seen        5',
      '  records scrubbed    ' + scrubbed,
      '  already clean       ' + clean,
      '  skipped (unsettled) 1',
      ...(versionRows > 0 ? ['  version rows scrubbed ' + versionRows] : []),
      ...(deleted > 0 ? ['  deleted records scrubbed ' + deleted] : []),
      '  1 record(s) still carry a credential and are still',
      '  mid-flight (pending / delivered), so a live dispatch may be working on them.',
      '  Re-run once they report status completed or failed.',
      '  NOT CLEANED: 1 record(s) keep a credential in their',
      '  VERSION HISTORY, in row(s) this run cannot rewrite. They are reachable through',
      '  events.getOne?includeHistory=true by an access holding read on the stream.',
      '  Revoke the relationship to invalidate the token, or delete the record.',
      '    ' + username + '/' + ids.otherType + ' (1 version row(s))'
    ], out);
  }

  it('[CSV1] a dry run counts the version rows, names what it cannot rewrite, and writes nothing', async function () {
    const before = await allRows();
    const out = runCli(['--dry-run']);
    assert.match(out, /^cmc-scrub-credentials: DRY-RUN \(no writes\)\n/);
    assertReport(out, { scrubbed: 1, clean: 3, versionRows: REWRITTEN.length, deleted: DELETED.length });
    assert.deepStrictEqual(await allRows(), before);
  });

  it('[CSV2] a run rewrites them, with the integrity computed again when it verified, and leaves every other row', async function () {
    const before = await allRows();
    const out = runCli();
    assert.match(out, /^cmc-scrub-credentials: rewrite\n/);
    assertReport(out, { scrubbed: 1, clean: 3, versionRows: REWRITTEN.length, deleted: DELETED.length });

    const rows = await allRows();
    assert.deepStrictEqual([...rows.keys()].sort(), [...before.keys()].sort(), 'no row added or removed');
    for (const key of [...REWRITTEN, ...DELETED]) {
      const was = before.get(ids[key]);
      const row = rows.get(ids[key]);
      const content = structuredClone(was.content);
      for (const holder of [content, content.acceptedBy ?? {}]) {
        for (const field of ['capabilityUrl', 'apiEndpoint']) if (holder[field] != null) holder[field] = cleanUrl;
      }
      assert.deepStrictEqual({ ...row, integrity: null }, { ...was, integrity: null, content }, key);
      if (integrity.events.isActive) {
        assert.notStrictEqual(row.integrity, was.integrity, key);
        assert.strictEqual(row.integrity, integrity.events.hash({ ...row, id: row.headId ?? row.id }), key + ': integrity matches the row');
      }
    }
    assert.deepStrictEqual(rows.get(ids.settled).content, { status: 'completed', capabilityUrl: cleanUrl, dataGrantAccessId: 'g1' });
    for (const key of Object.keys(ids).filter((k) => k !== 'settled' && !REWRITTEN.includes(k) && !DELETED.includes(k))) {
      assert.deepStrictEqual(rows.get(ids[key]), before.get(ids[key]), key + ': untouched');
    }
    const history = await mall.events.getHistory(username, ids.settled);
    assert.strictEqual(history.length, 3);
    assert.ok(!JSON.stringify(history).includes(token), 'nothing left in the history');
  });

  it('[CSV3] a second run finds no version row to rewrite, and reports only what it cannot', async function () {
    const before = await allRows();
    assertReport(runCli(), { scrubbed: 0, clean: 4, versionRows: 0, deleted: 0 });
    assert.deepStrictEqual(await allRows(), before);
  });

  it('[CSV4] once the record settles, its version rows are rewritten', async function () {
    await mall.events.update(username, { ...(await mall.events.getOne(username, ids.midFlight)), content: { status: 'completed', capabilityUrl: cleanUrl } }, null, { skipVersioning: true });
    const out = runCli();
    assert.match(out, /skipped \(unsettled\) 0\n {2}version rows scrubbed 1\n/);
    assert.deepStrictEqual((await allRows()).get(ids.midFlightV).content, { status: 'pending', capabilityUrl: cleanUrl });
  });

  it('[CSV5] a stored integrity that does not verify, or none, is kept as stored; the first is listed', async function () {
    const store = mall.events.eventsStores.get('local');
    const stored = { bogusV: 'EVENT:0:sha256-bogus', noIntegrityV: null };
    const dirty = { status: 'pending', capabilityUrl: dirtyUrl };
    await head('odd', { content: { status: 'failed', capabilityUrl: cleanUrl } });
    try {
      for (const key of Object.keys(stored)) {
        await version(key, 'odd', { content: dirty });
        await store._rewriteRowContent(username, ids[key], () => ({ content: dirty, integrity: stored[key] }));
      }
      for (const args of [['--dry-run'], []]) {
        const out = runCli(args);
        assert.match(out, /version rows scrubbed 2\n/);
        assert.ok(out.includes('  1 record(s) with a rewritten version or deleted row whose integrity does\n  not verify: kept as stored.\n    ' + username + '/' + ids.odd + '\n'), out);
      }
      for (const key of Object.keys(stored)) {
        const row = (await allRows()).get(ids[key]);
        assert.deepStrictEqual(row.content, { status: 'pending', capabilityUrl: cleanUrl }, key);
        assert.strictEqual(row.integrity ?? null, stored[key], key);
      }
    } finally {
      // As the integrity check of the test run wants them.
      for (const key of Object.keys(stored)) {
        await store._rewriteRowContent(username, ids[key], (row) => ({ content: row.content, integrity: integrity.events.hash({ ...row, id: row.headId }) }));
      }
    }
  });

  it('[CSV6] the version rows a core writes with forceKeepHistory are rewritten', async function () {
    await head('kept', { content: { status: 'pending', capabilityUrl: dirtyUrl } });
    // read by the store at each update
    const restore = require('test-helpers').injectTestConfigSnapshot({ versioning: { forceKeepHistory: true } });
    try {
      for (const status of ['delivered', 'completed']) {
        await mall.events.update(username, { ...(await mall.events.getOne(username, ids.kept)), content: { status, capabilityUrl: dirtyUrl } });
      }
    } finally {
      restore();
    }
    assert.strictEqual((await mall.events.getHistory(username, ids.kept)).length, 2, 'two versions');
    const out = runCli();
    assert.match(out, /records scrubbed {4}1\n/);
    assert.match(out, /version rows scrubbed 2\n/);
    const history = await mall.events.getHistory(username, ids.kept);
    assert.deepStrictEqual(history.map((v) => v.content).sort((a, b) => (a.status < b.status ? -1 : 1)),
      [{ status: 'delivered', capabilityUrl: cleanUrl }, { status: 'pending', capabilityUrl: cleanUrl }]);
    for (const v of history) assert.strictEqual(v.integrity, integrity.events.hash(v));
  });
});
