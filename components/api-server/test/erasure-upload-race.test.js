/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [ERUR] a file upload landing while the account is being erased, after the
 * step that removes the account (its index entry) and before the step that
 * wipes its directory: the configured file engine refuses it, on a first
 * erasure and on a resumed one (run by a process that did not start it).
 */

/* global initTests, initCore, getNewFixture, assert, cuid */

const sinon = require('sinon');
const { Readable } = require('node:stream');
const { getConfig } = require('@pryv/boiler');
const storage = require('storage');
const { getStorageLayer } = require('storage');
const { getEventFiles } = require('storage/src/eventFiles/getEventFiles.ts');
const { Deletion } = require('business/src/auth/deletion.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');

const STALE_MS = 16 * 60 * 1000;

describe('[ERUR] a late file upload racing an account erasure', function () {
  this.timeout(120000);

  let config, storageLayer, eventFiles;
  const fixtures = [];
  const userLocalDirectory = storage.userLocalDirectory;

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    storageLayer = await getStorageLayer();
    eventFiles = await getEventFiles();
  });

  afterEach(function () {
    sinon.restore();
  });

  after(async function () {
    for (const f of fixtures) await f.clean();
  });

  async function newAccount () {
    const fx = getNewFixture();
    fixtures.push(fx);
    const username = uniqueName('erur', 20);
    const fu = await fx.user(username);
    await fu.stream({ id: 'erur-' + cuid().slice(-10), name: 'ERUR ' + username });
    return { id: fu.attrs.id, username };
  }

  // Runs an upload right after the account's removal (the step that follows
  // it), then the step itself (or `fault` instead); the upload's outcome.
  function uploadAfterRemoval (u, fault = null) {
    const outcome = { done: false, err: null };
    const step = sinon.stub(Deletion.prototype, 'deleteAuditDataStorageAgain').callsFake(async function (context, params, result, next) {
      try {
        await eventFiles.saveAttachmentFromStream(Readable.from([Buffer.from('late upload')]), u.id, 'erur-event');
      } catch (err) {
        outcome.err = err;
      }
      outcome.done = true;
      if (fault != null) return next(fault);
      return step.wrappedMethod.call(this, context, params, result, next);
    });
    return outcome;
  }

  it('[ERUR1] an upload after the account removal is refused, and the erasure completes leaving no file', async function () {
    const u = await newAccount();
    const outcome = uploadAfterRemoval(u);
    assert.strictEqual(await new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false }), true);
    assert.ok(outcome.done, 'the upload ran');
    assert.strictEqual(outcome.err?.code, 'USER_ERASED', 'refused: ' + outcome.err);
    assert.strictEqual(await eventFiles.getFileStorageInfos(u.id), 0);
  });

  it('[ERUR2] a resumed erasure, in a process that holds no mark of it, refuses the upload too and completes', async function () {
    const u = await newAccount();
    const first = uploadAfterRemoval(u, new Error('injected fault'));
    await assert.rejects(new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false }), /injected fault/);
    assert.strictEqual(first.err?.code, 'USER_ERASED', 'refused in the first attempt: ' + first.err);
    sinon.restore();
    // As a process that did not run the first attempt (a restart, another worker).
    userLocalDirectory.forgetErasedTestOnly(u.id);
    const erasures = await getErasuresLocal();
    const record = await erasures.get(u.id);
    assert.ok(record?.doneSteps.includes('deleteUser'), 'stopped after the account removal: ' + JSON.stringify(record));
    await erasures.put({ ...record, updatedAt: record.updatedAt - STALE_MS });
    const resumed = uploadAfterRemoval(u);
    assert.strictEqual(await new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false, resumeOnly: true }), true);
    assert.ok(resumed.done, 'the upload ran in the resumed erasure');
    assert.strictEqual(resumed.err?.code, 'USER_ERASED', 'refused: ' + resumed.err);
    assert.strictEqual(await erasures.get(u.id), null, 'the erasure completed');
    assert.strictEqual(await eventFiles.getFileStorageInfos(u.id), 0);
  });

  // PostgreSQL file storage: a save that started while the account was
  // indexed and commits after the whole erasure (whose purges could not see
  // its uncommitted rows) is refused once committed, its rows removed.
  it('[ERUR3] PostgreSQL file storage: a save started before the erasure and committed after it leaves no row', async function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
    const { EventPGFiles } = require('storages/engines/postgresql/src/EventPGFiles.ts');
    const pgFiles = new EventPGFiles();
    await pgFiles.init();
    const u = await newAccount();
    let release, firstChunkTaken;
    const gate = new Promise((resolve) => { release = resolve; });
    const taken = new Promise((resolve) => { firstChunkTaken = resolve; });
    const body = Readable.from((async function * () {
      yield Buffer.alloc(1024 * 1024 + 10, 1);
      firstChunkTaken();
      await gate;
      yield Buffer.from('end of the upload');
    })());
    const saving = pgFiles.saveAttachmentFromStream(body, u.id, 'erur-pg-event');
    saving.catch(() => {});
    await taken; // past the first check, one chunk written in its open transaction
    assert.strictEqual(await new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false }), true);
    release();
    await assert.rejects(saving, (err) => err.code === 'USER_ERASED');
    const rows = await pgFiles.db.query('SELECT 1 FROM attachment_files WHERE user_id = $1', [u.id]);
    assert.strictEqual(rows.rows.length, 0, 'no row of the erased account');
  });

  // An erasure run by a process that is not a worker of the core (an operator
  // tool): its erasing mark reaches the workers through the broker before the
  // first step removes anything.
  it('[ERUR5] the erasure waits for the broker to route its erasing mark before its first step', async function () {
    const u = await newAccount();
    const order = [];
    const { pubsub } = require('messages');
    sinon.stub(pubsub, 'flushPublished').callsFake(async () => { order.push('marks routed'); return 'routed'; });
    const first = sinon.stub(Deletion.prototype, 'recordAccountDeleted').callsFake(function (...args) {
      order.push('first step');
      return first.wrappedMethod.apply(this, args);
    });
    assert.strictEqual(await new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false }), true);
    assert.deepStrictEqual(order.slice(0, 2), ['marks routed', 'first step'], JSON.stringify(order));
    assert.strictEqual(order.filter((o) => o === 'marks routed').length, 2, 'the erased mark is routed too: ' + JSON.stringify(order));
  });

  it('[ERUR4] the erasure purges the account\'s files once more after its directory is wiped', async function () {
    const u = await newAccount();
    let wiped = false;
    const wipe = sinon.stub(Deletion.prototype, 'deleteAuditData').callsFake(async function (context, params, result, next) {
      return wipe.wrappedMethod.call(this, context, params, result, (err) => { wiped = true; next(err); });
    });
    const calls = [];
    const purge = sinon.stub(eventFiles, 'removeAllForUser').callsFake(async function (userId) {
      calls.push({ userId, wiped });
      return purge.wrappedMethod.call(this, userId);
    });
    assert.strictEqual(await new Deletion(null, storageLayer, config).eraseAccount(u, { teardown: false }), true);
    assert.ok(calls.some((c) => c.userId === u.id && c.wiped), 'a purge after the wipe: ' + JSON.stringify(calls));
  });
});
