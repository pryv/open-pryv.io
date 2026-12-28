/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The core's storage-size job: `account.get` `storageUsed` is written only by
 * this pass, so without it every account reads 0 / 0 (reported from a
 * three-core deployment, 2026-11-12, where nothing scheduled bin/nightly).
 *
 * Pattern C: initCore + coreRequest + getNewFixture + cuid.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, sinon */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { storageUsedIntervalMs, computeStorageUsedForAllAccounts, startStorageUsedJob, DEFAULT_INTERVAL_HOURS } =
  require('api-server/src/methods/helpers/storageUsedJob.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const { Size } = require('storage');

const quietLogger = () => {
  const errors = [];
  return { info: () => {}, warn: () => {}, error: (m) => errors.push(m), errors };
};

describe('[STUJ] storage-size job', function () {
  let fixtures, username, token;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const stream = await user.stream({ id: cuid(), name: 'stuj' });
    for (let i = 0; i < 3; i++) await stream.event({ type: 'note/txt', content: 'stuj ' + i });
  });

  after(async function () {
    await fixtures.clean();
  });

  const storageUsed = async () => {
    const res = await coreRequest.get('/' + username + '/account').set('Authorization', token);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.account.storageUsed;
  };

  it('[STUJ1] interval: 24 h by default, the configured hours, 0 (or an unusable value) turns it off', function () {
    const cfg = (v) => ({ get: (k) => (k === 'account:storageUsed:intervalHours' ? v : undefined) });
    assert.strictEqual(DEFAULT_INTERVAL_HOURS, 24);
    assert.strictEqual(storageUsedIntervalMs(cfg(undefined)), 24 * 3600000);
    assert.strictEqual(storageUsedIntervalMs(cfg(6)), 6 * 3600000);
    assert.strictEqual(storageUsedIntervalMs(cfg(0)), 0);
    assert.strictEqual(storageUsedIntervalMs(cfg(-1)), 0);
    assert.strictEqual(startStorageUsedJob(cfg(0)), null, 'off: no timer');
  });

  it('[STUJ2] a pass writes the account\'s real figures (dbDocuments counts its streams and events)', async function () {
    const repository = await getUsersRepository();
    const userId = await repository.getUserIdForUsername(username);
    await repository.setStorageUsed(userId, { dbDocuments: 0, attachedFiles: 0 });
    assert.strictEqual((await storageUsed()).dbDocuments, 0);
    const logger = quietLogger();
    const r = await computeStorageUsedForAllAccounts(logger);
    assert.ok(r.accounts >= 1 && r.updated >= 1, JSON.stringify(r));
    assert.deepStrictEqual(logger.errors, []);
    const after = await storageUsed();
    assert.ok(after.dbDocuments >= 4, 'one stream and three events at least: ' + JSON.stringify(after));
    assert.strictEqual(typeof after.attachedFiles, 'number');
  });

  it('[STUJ3] an account that fails is logged and skipped; the others are still updated', async function () {
    const repository = await getUsersRepository();
    const userId = await repository.getUserIdForUsername(username);
    const other = cuid();
    await fixtures.user(other);
    const otherId = await repository.getUserIdForUsername(other);
    const original = Size.prototype.computeForUser;
    const stub = sinon.stub(Size.prototype, 'computeForUser').callsFake(async function (user, ...rest) {
      if (user.id === otherId) throw new Error('stuj read failure');
      return original.call(this, user, ...rest);
    });
    try {
      await repository.setStorageUsed(userId, { dbDocuments: 0, attachedFiles: 0 });
      assert.strictEqual((await storageUsed()).dbDocuments, 0);
      const logger = quietLogger();
      const r = await computeStorageUsedForAllAccounts(logger);
      assert.strictEqual(r.failed, 1, JSON.stringify(r));
      assert.strictEqual(logger.errors.length, 1);
      assert.match(logger.errors[0], new RegExp(`"${other}".*stuj read failure`));
      assert.ok((await storageUsed()).dbDocuments >= 4, 'the healthy account was still updated');
    } finally {
      stub.restore();
    }
  });

  it('[STUJ4] the started job runs its first pass after the delay, then stops on request', async function () {
    const repository = await getUsersRepository();
    const userId = await repository.getUserIdForUsername(username);
    await repository.setStorageUsed(userId, { dbDocuments: 0, attachedFiles: 0 });
    assert.strictEqual((await storageUsed()).dbDocuments, 0);
    const job = startStorageUsedJob({ get: () => undefined }, { firstPassDelayMs: 50, state: null });
    try {
      let figures = await storageUsed();
      for (let i = 0; i < 100 && figures.dbDocuments === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        figures = await storageUsed();
      }
      assert.ok(figures.dbDocuments >= 4, JSON.stringify(figures));
    } finally {
      job.stop();
    }
  });

  /** The platform store's expiring entries, in memory. */
  function memoryState () {
    const rows = new Map();
    return {
      rows,
      async getAccessState (key) { return rows.get(key) ?? null; },
      async setAccessStateIfAbsent (key, value, expiresAt) {
        if (rows.has(key)) return false;
        rows.set(key, { value, expiresAt });
        return true;
      },
      async deleteAccessState (key) { rows.delete(key); }
    };
  }

  function capture () {
    const lines = [];
    return { lines, info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m), debug: () => {} };
  }

  const until = async (check) => {
    for (let i = 0; i < 1000 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const cfg = { get: (k) => (k === 'core:id' ? 'stuj-core' : undefined) };

  it('[STUJ5] a complete pass is recorded for one interval; a start within it runs no pass and says when the next one runs', async function () {
    this.timeout(60000);
    const state = memoryState();
    const logger = capture();
    const t = 1800000000000;
    const job = startStorageUsedJob(cfg, { firstPassDelayMs: 20, state, logger, now: () => t });
    try {
      await until(() => state.rows.size > 0);
    } finally {
      job.stop();
    }
    const row = state.rows.get('storage-used-last-pass:stuj-core');
    assert.ok(row != null, JSON.stringify(logger.lines));
    assert.strictEqual(row.value.at, t);
    assert.strictEqual(row.expiresAt, t + DEFAULT_INTERVAL_HOURS * 3600000);
    assert.ok(row.value.accounts >= 1);
    assert.ok(logger.lines.some((l) => /^storage-size pass started, \d+ account\(s\) listed$/.test(l)), JSON.stringify(logger.lines));
    // A restart three hours later: no pass at boot.
    const again = capture();
    const restarted = startStorageUsedJob(cfg, { firstPassDelayMs: 20, state, logger: again, now: () => t + 3 * 3600000 });
    try {
      await until(() => again.lines.some((l) => l.includes('no pass at this start')));
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      restarted.stop();
    }
    assert.ok(again.lines.some((l) => l.includes('no pass at this start') && l.includes(new Date(t + DEFAULT_INTERVAL_HOURS * 3600000).toISOString())), JSON.stringify(again.lines));
    assert.ok(!again.lines.some((l) => l.startsWith('storage-size pass started')), 'no pass: ' + JSON.stringify(again.lines));
  });

  it('[STUJ6] a pass that threw is not recorded: the next start runs one', async function () {
    this.timeout(60000);
    const state = memoryState();
    const logger = capture();
    const repository = await getUsersRepository();
    const stub = sinon.stub(repository, 'getAllUsersIdAndName').rejects(new Error('stuj6 listing failure'));
    const job = startStorageUsedJob(cfg, { firstPassDelayMs: 20, state, logger });
    try {
      await until(() => logger.lines.some((l) => l.includes('stuj6 listing failure')));
    } finally {
      job.stop();
      stub.restore();
    }
    assert.ok(logger.lines.some((l) => l.startsWith('storage-size pass failed') && l.includes('stuj6 listing failure')), JSON.stringify(logger.lines));
    assert.strictEqual(state.rows.size, 0, 'nothing recorded');
  });

  it('[STUJ7] an account gone from the users index during the pass is not written to', async function () {
    this.timeout(60000);
    const repository = await getUsersRepository();
    const userId = await repository.getUserIdForUsername(username);
    await repository.setStorageUsed(userId, { dbDocuments: 0, attachedFiles: 0 });
    const stub = sinon.stub(repository, 'getUsernameForUserId').callsFake(async () => null);
    let r;
    try {
      r = await computeStorageUsedForAllAccounts(quietLogger());
    } finally {
      stub.restore();
    }
    assert.strictEqual(r.updated, 0, JSON.stringify(r));
    assert.strictEqual(r.failed, 0);
    assert.strictEqual(r.gone, r.accounts);
    assert.strictEqual((await storageUsed()).dbDocuments, 0, 'left alone');
  });

  it('[STUJ8] an account in the users index whose account data is not written yet (a restore in progress) is not written to', async function () {
    this.timeout(60000);
    const repository = await getUsersRepository();
    const id = cuid();
    await repository.usersIndex.addUser('stuj8' + cuid().slice(-12), id);
    try {
      const logger = quietLogger();
      const r = await computeStorageUsedForAllAccounts(logger);
      assert.ok(r.gone >= 1, JSON.stringify(r));
      assert.deepStrictEqual(logger.errors.filter((m) => m.includes(id)), []);
      assert.strictEqual(await repository.getOnePropertyValue(id, 'dbDocuments'), null, 'no figure written before the account data');
      assert.strictEqual(await repository.getOnePropertyValue(id, 'attachedFiles'), null);
    } finally {
      await repository.usersIndex.deleteById(id);
    }
  });

  it('[STUJ9] the erasures in progress unreadable: the pass goes on, logged', async function () {
    this.timeout(60000);
    const { getErasuresLocal } = require('business/src/auth/erasures.ts');
    const repository = await getUsersRepository();
    const userId = await repository.getUserIdForUsername(username);
    await repository.setStorageUsed(userId, { dbDocuments: 0, attachedFiles: 0 });
    const erasures = await getErasuresLocal();
    const stub = sinon.stub(erasures, 'listAll').rejects(new Error('stuj9 erasures failure'));
    const logger = capture();
    try {
      const r = await computeStorageUsedForAllAccounts(logger);
      assert.ok(r.updated >= 1, JSON.stringify(r));
    } finally {
      stub.restore();
    }
    assert.ok(logger.lines.some((l) => l.includes('could not be read') && l.includes('stuj9 erasures failure')), JSON.stringify(logger.lines));
    assert.ok((await storageUsed()).dbDocuments >= 4);
  });

  it('[STUJ10] a pass where every account failed is not recorded: the next start runs one', async function () {
    this.timeout(60000);
    const state = memoryState();
    const logger = capture();
    const stub = sinon.stub(Size.prototype, 'computeForUser').rejects(new Error('stuj10 read failure'));
    const job = startStorageUsedJob(cfg, { firstPassDelayMs: 20, state, logger });
    try {
      await until(() => logger.lines.some((l) => l.includes('no account could be updated')));
    } finally {
      job.stop();
      stub.restore();
    }
    assert.ok(logger.lines.some((l) => l.includes('no account could be updated')), JSON.stringify(logger.lines.slice(-5)));
    assert.strictEqual(state.rows.size, 0, 'nothing recorded');
  });
});
