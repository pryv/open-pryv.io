/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [SMXA] the lifetimes of sessions and password-reset requests are read at
 * each use (the storages start before the platform store's values are
 * loaded): a change of `auth.sessionMaxAge` / `auth.passwordResetRequestMaxAge`
 * applies to the next session, touch or request, on the engine the run
 * selects; a value that is not a positive number reads as the default.
 */

const assert = require('node:assert/strict');
const storage = require('storage');
const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');
const { resolveMaxAge } = require('storages/interfaces/_shared/maxAge.ts');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

const call = (fn) => new Promise((resolve, reject) => fn((err, res) => err ? reject(err) : resolve(res)));
const expiresOf = (doc) => new Date(doc.expires).getTime();

describe('[SMXA] storage lifetimes read at use', () => {
  let layer;
  let restore = null;

  before(async () => {
    layer = await storage.getStorageLayer();
  });

  afterEach(async () => {
    if (restore != null) restore();
    restore = null;
    await call((cb) => layer.sessions.clearAll(cb));
    await call((cb) => layer.passwordResetRequests.clearAll(cb));
  });

  async function onlyDoc (store) {
    const docs = await call((cb) => store.exportAll(cb));
    assert.equal(docs.length, 1, JSON.stringify(docs));
    return docs[0];
  }

  function near (actual, expected, label) {
    assert.ok(Math.abs(actual - expected) < 5000, `${label}: ${actual} is not near ${expected}`);
  }

  it('[SMXA1] a session takes the lifetime in force when it is created, and again at each touch', async () => {
    await call((cb) => layer.sessions.clearAll(cb));
    restore = injectTestConfigSnapshot({ auth: { sessionMaxAge: 10 * MIN } });
    const id = await call((cb) => layer.sessions.generate({ username: 'smxa-user' }, null, cb));
    near(expiresOf(await onlyDoc(layer.sessions)), Date.now() + 10 * MIN, 'created');
    restore();
    restore = injectTestConfigSnapshot({ auth: { sessionMaxAge: 30 * MIN } });
    await call((cb) => layer.sessions.touch(id, cb));
    near(expiresOf(await onlyDoc(layer.sessions)), Date.now() + 30 * MIN, 'touched after the change');
  });

  it('[SMXA2] a password-reset request takes the lifetime in force when it is made', async () => {
    await call((cb) => layer.passwordResetRequests.clearAll(cb));
    restore = injectTestConfigSnapshot({ auth: { passwordResetRequestMaxAge: 7 * MIN } });
    await call((cb) => layer.passwordResetRequests.generate('smxa-user', cb));
    near(expiresOf(await onlyDoc(layer.passwordResetRequests)), Date.now() + 7 * MIN, 'first request');
    restore();
    restore = injectTestConfigSnapshot({ auth: { passwordResetRequestMaxAge: 20 * MIN } });
    await call((cb) => layer.passwordResetRequests.generate('smxa-user', cb));
    near(expiresOf(await onlyDoc(layer.passwordResetRequests)), Date.now() + 20 * MIN, 'a request after the change');
  });

  it('[SMXA3] a value that is not a positive number reads as the engine\'s default', async () => {
    await call((cb) => layer.sessions.clearAll(cb));
    restore = injectTestConfigSnapshot({ auth: { sessionMaxAge: 'one day' } });
    await call((cb) => layer.sessions.generate({ username: 'smxa-user' }, null, cb));
    near(expiresOf(await onlyDoc(layer.sessions)), Date.now() + 14 * DAY, 'default');
  });

  it('[SMXA4] resolveMaxAge: a number, a function read at each call, the fallback otherwise', () => {
    assert.equal(resolveMaxAge(5, 9), 5);
    let v = 7;
    const fn = () => v;
    assert.equal(resolveMaxAge(fn, 9), 7);
    v = 11;
    assert.equal(resolveMaxAge(fn, 9), 11, 'read again');
    for (const bad of [0, -1, NaN, Infinity, '5', null, undefined, () => '5', () => { throw new Error('x'); }]) {
      assert.equal(resolveMaxAge(bad, 9), 9, String(bad));
    }
  });
});
