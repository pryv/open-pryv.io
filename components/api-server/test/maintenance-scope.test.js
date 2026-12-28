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
 * [MNSC] work that legitimately runs longer than a request may (account
 * erasure, the background storage-size pass) runs in the maintenance scope,
 * where the database time limits of request handling do not apply. Checked on
 * the real code paths: the scope must reach every erasure step, whatever
 * awaits lie between the entry point and the statements.
 */

/* global initTests, initCore, getNewFixture, coreRequest, assert, cuid */

const { AsyncLocalStorage } = require('node:async_hooks');
const sinon = require('sinon');
const { getConfig } = require('@pryv/boiler');
const { getStorageLayer, Size } = require('storage');
const { isInMaintenance } = require('storages');
const { Deletion } = require('business/src/auth/deletion.ts');
const { startStorageUsedJob } = require('api-server/src/methods/helpers/storageUsedJob.ts');

const ERASURE_STEPS = ['recordAccountDeleted', 'deleteUserFiles', 'deleteHFData', 'deleteAttachments', 'deleteAuditDataStorage', 'deleteUser', 'deleteAuditDataStorageAgain', 'deleteAuditData', 'deleteAttachmentsAgain', 'retainManagedData', 'dropHFDataAgain'];

describe('[MNSC] maintenance scope on long legitimate work', function () {
  this.timeout(60000);
  let config, storageLayer, fixture;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/auth/delete.ts').default(global.app.api);
    config = await getConfig();
    storageLayer = await getStorageLayer();
    fixture = getNewFixture();
  });

  after(async function () {
    sinon.restore();
    await fixture.clean();
  });

  afterEach(() => sinon.restore());

  it('[MNSC1] every step of an account erasure runs in the maintenance scope', async () => {
    const username = uniqueName('mnsc', 20);
    const user = await fixture.user(username);
    const stream = await user.stream({ id: 'mnsc-' + cuid().slice(-10), name: 'MNSC' });
    await stream.event({ type: 'note/txt', content: 'to erase' });
    const seen = {};
    for (const name of ERASURE_STEPS) {
      const original = Deletion.prototype[name];
      sinon.stub(Deletion.prototype, name).callsFake(function (...args) {
        seen[name] = isInMaintenance();
        return original.apply(this, args);
      });
    }
    assert.strictEqual(isInMaintenance(), false);
    await new Deletion(null, storageLayer, config).eraseAccount({ id: user.attrs.id, username }, { teardown: false });
    assert.deepStrictEqual(Object.keys(seen).sort(), [...ERASURE_STEPS].sort(), 'every step ran');
    for (const name of ERASURE_STEPS) assert.strictEqual(seen[name], true, name + ' ran in the maintenance scope');
    assert.strictEqual(isInMaintenance(), false, 'the scope does not leak to the caller');
  });

  it('[MNSC3] the scope covers an erasure step only: what follows its `next` is limited again', async () => {
    let inStep = null;
    sinon.stub(Deletion.prototype, 'openErasureRecord').callsFake(function (context, params, result, next) {
      inStep = isInMaintenance();
      next();
    });
    const [firstStep] = new Deletion(null, storageLayer, config).erasureSteps({ teardown: false });
    const afterNext = await new Promise((resolve) => {
      firstStep({ user: { id: 'mnsc3', username: 'mnsc3' } }, {}, {}, () => resolve(isInMaintenance()));
    });
    assert.strictEqual(inStep, true, 'the step runs in the scope');
    assert.strictEqual(afterNext, false, 'the rest of the chain does not');
  });

  // The steps' own statements, however deep (callback-style storage calls,
  // parallel deletes, the heartbeat): each pool choice is made in the scope,
  // which is what sends it to the unlimited pool of a limited process.
  // Only the statements of the erasure under test are counted: they are the
  // ones issued from its own async context, marked below. Work left running by
  // earlier tests of the same process (their requests, sweeps, audit writes)
  // issues statements meanwhile, outside any scope, and is not the erasure's.
  it('[MNSC4] every statement of a real erasure is issued in the maintenance scope, through eraseAccount and auth.delete', async function () {
    const { DatabasePG } = require('storages/engines/postgresql/src/DatabasePG.ts');
    const { databasePG } = require('storages');
    if (databasePG == null) return this.skip(); // PostgreSQL only
    const adminKey = config.get('auth:adminAccessKey');
    const ofThisErasure = new AsyncLocalStorage();
    const choices = [];
    const writes = [];
    const originalChoice = DatabasePG.prototype._poolForCall;
    sinon.stub(DatabasePG.prototype, '_poolForCall').callsFake(function () {
      if (ofThisErasure.getStore() === true) choices.push(isInMaintenance());
      return originalChoice.call(this);
    });
    // Statements issued outside the scope, named in the failure message.
    const outside = [];
    const originalQuery = DatabasePG.prototype.query;
    sinon.stub(DatabasePG.prototype, 'query').callsFake(function (text, params) {
      if (ofThisErasure.getStore() === true && /^\s*(DELETE|DROP)\b/i.test(text)) {
        const inScope = isInMaintenance();
        writes.push(inScope);
        if (!inScope) outside.push(String(text).replace(/\s+/g, ' ').slice(0, 120));
      }
      return originalQuery.call(this, text, params);
    });
    const makeUser = async (prefix) => {
      const username = uniqueName(prefix, 20);
      const user = await fixture.user(username);
      const stream = await user.stream({ id: prefix + '-' + cuid().slice(-10), name: prefix });
      await stream.event({ type: 'note/txt', content: 'to erase' });
      return { user, username };
    };
    const direct = await makeUser('mnsd');
    const viaRoute = await makeUser('mnsr');
    await ofThisErasure.run(true, () => new Deletion(null, storageLayer, config).eraseAccount({ id: direct.user.attrs.id, username: direct.username }, { teardown: false }));
    assert.ok(choices.length > 0, 'the erasure issued statements');
    assert.ok(choices.every((v) => v === true), choices.filter((v) => !v).length + ' of ' + choices.length + ' pool choices made outside the scope');

    writes.length = 0;
    outside.length = 0;
    // The route's request is served from the server's own async context: mark
    // its method call, the whole auth.delete chain of this one account.
    const api = global.app.api;
    const originalCall = api.call;
    sinon.stub(api, 'call').callsFake(function (context, params, callback) {
      const call = () => originalCall.call(this, context, params, callback);
      const ours = context?.methodId === 'auth.delete' && context.user?.username === viaRoute.username;
      return ours ? ofThisErasure.run(true, call) : call();
    });
    const res = await coreRequest.delete('/users/' + viaRoute.username).set('Authorization', adminKey);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(writes.length > 0, 'the route erased through DatabasePG.query');
    assert.ok(writes.every((v) => v === true), writes.filter((v) => !v).length + ' of ' + writes.length +
      ' deletes issued outside the scope: ' + JSON.stringify(outside));
  });

  it('[MNSC2] a storage-size pass runs in the maintenance scope', async () => {
    const user = await fixture.user(uniqueName('mnsd', 20));
    assert.ok(user);
    const seen = [];
    let resolvePass;
    const passed = new Promise((resolve) => { resolvePass = resolve; });
    sinon.stub(Size.prototype, 'computeForUser').callsFake(async function () {
      seen.push(isInMaintenance());
      resolvePass();
    });
    // No record of the last pass: a pass recorded by another test would hold this one back a day.
    const job = startStorageUsedJob({ get: (key) => key === 'account:storageUsed:intervalHours' ? 24 : config.get(key) }, { firstPassDelayMs: 0, state: null });
    try {
      await passed;
    } finally {
      job.stop();
    }
    assert.ok(seen.length > 0);
    assert.ok(seen.every((v) => v === true), 'computed in the maintenance scope');
  });
});

describe('[STMC] a statement stopped by the database time limit, through the API', function () {
  this.timeout(60000);
  let fixture, username, token, mall;

  before(async function () {
    await initTests();
    await initCore();
    fixture = getNewFixture();
    username = uniqueName('stmc', 20);
    const user = await fixture.user(username);
    token = cuid();
    await user.access({ type: 'personal', token });
    await user.session(token);
    mall = await require('mall').getMall();
  });

  after(async function () {
    sinon.restore();
    await fixture.clean();
  });

  it('[STMC1] answers 503 api-unavailable without Retry-After, and the next call is served', async () => {
    const original = mall.streams.get.bind(mall.streams);
    sinon.stub(mall.streams, 'get').callsFake(async (userId, query) => {
      if (query?.childrenDepth === -1) {
        const err = new Error('canceling statement due to statement timeout');
        err.code = '57014';
        throw err;
      }
      return original(userId, query);
    });
    const res = await coreRequest.get('/' + username + '/streams').set('Authorization', token);
    assert.strictEqual(res.status, 503, JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'api-unavailable');
    assert.match(res.body.error.message, /ran longer than this server allows/);
    assert.strictEqual(res.headers['retry-after'], undefined);
    sinon.restore();
    const ok = await coreRequest.get('/' + username + '/streams').set('Authorization', token);
    assert.strictEqual(ok.status, 200);
  });

  // The real path: the statement fails in the PostgreSQL store, the store
  // layer and then the method each wrap the error on the way up.
  it('[STMC2] a statement cancelled in the store answers 503 on events.getOne and events.update', async function () {
    const { databasePG } = require('storages');
    if (databasePG == null) return this.skip(); // PostgreSQL only
    const streamId = 'stmc-' + cuid().slice(-10);
    const created = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id: streamId, name: 'STMC ' + streamId });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const ev = await coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [streamId], type: 'note/txt', content: 'x' });
    assert.strictEqual(ev.status, 201, JSON.stringify(ev.body));
    const eventId = ev.body.event.id;
    const original = databasePG.query.bind(databasePG);
    sinon.stub(databasePG, 'query').callsFake(async (text, params) => {
      if (Array.isArray(params) && params.includes(eventId)) {
        const err = new Error('canceling statement due to statement timeout');
        err.code = '57014';
        throw err;
      }
      return original(text, params);
    });
    try {
      const get = await coreRequest.get('/' + username + '/events/' + eventId).set('Authorization', token);
      assert.strictEqual(get.status, 503, JSON.stringify(get.body));
      assert.strictEqual(get.body.error.id, 'api-unavailable');
      const update = await coreRequest.put('/' + username + '/events/' + eventId).set('Authorization', token).send({ content: 'y' });
      assert.strictEqual(update.status, 503, JSON.stringify(update.body));
      assert.strictEqual(update.body.error.id, 'api-unavailable');
    } finally {
      sinon.restore();
    }
  });

  // events.get is streamed: the statement runs when its cursor is first read,
  // after the method has returned, and its failure reaches the transport from
  // the stream. A batch drains that stream itself and answered the raw
  // storage error as `unexpected-error`.
  it('[STMC3] a cancelled events.get cursor answers 503 over HTTP and inside a batch', async function () {
    const { databasePG } = require('storages');
    if (databasePG == null) return this.skip(); // PostgreSQL only
    const streamId = 'stmc3-' + cuid().slice(-10);
    const created = await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id: streamId, name: 'STMC3 ' + streamId });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const ev = await coreRequest.post('/' + username + '/events').set('Authorization', token).send({ streamIds: [streamId], type: 'note/txt', content: 'x' });
    assert.strictEqual(ev.status, 201, JSON.stringify(ev.body));
    const original = databasePG.queryIterable.bind(databasePG);
    let cancelled = 0;
    sinon.stub(databasePG, 'queryIterable').callsFake((text, params, batchSize) => {
      if (Array.isArray(params) && params.includes(streamId)) {
        cancelled++;
        return (async function * () {
          const err = new Error('canceling statement due to statement timeout');
          err.code = '57014';
          throw err;
        })();
      }
      return original(text, params, batchSize);
    });
    try {
      const get = await coreRequest.get('/' + username + '/events').set('Authorization', token)
        .query({ streams: JSON.stringify([streamId]) });
      assert.strictEqual(get.status, 503, JSON.stringify(get.body));
      assert.strictEqual(get.body.error.id, 'api-unavailable');
      assert.match(get.body.error.message, /ran longer than this server allows/);
      const batch = await coreRequest.post('/' + username).set('Authorization', token).send([
        { method: 'events.get', params: { streams: [streamId] } },
        { method: 'streams.get', params: {} }
      ]);
      assert.strictEqual(batch.status, 200, JSON.stringify(batch.body));
      assert.strictEqual(batch.body.results[0].error?.id, 'api-unavailable', JSON.stringify(batch.body.results[0]));
      assert.match(batch.body.results[0].error.message, /ran longer than this server allows/);
      assert.ok(Array.isArray(batch.body.results[1].streams), 'the next call of the batch is served');
      assert.strictEqual(cancelled, 2, 'both reads went through the stubbed cursor');
    } finally {
      sinon.restore();
    }
  });
});
